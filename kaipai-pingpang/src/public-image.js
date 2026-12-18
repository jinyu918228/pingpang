import jpeg from 'jpeg-js';
import {PNG} from 'pngjs';
import {crc32} from 'node:zlib';

const maxPixels = 4_000_000;
const jpgPrefix = 'data:image/jpeg;base64,';
const pngPrefix = 'data:image/png;base64,';

// Check the size before allocating decoded pixels. Do not let a second header
// change the dimensions. PNG.sync.read validates the signature and pixels.
function validPng(bytes) {
  if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 ||
      bytes.toString('latin1',12,16) !== 'IHDR') return false;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width*height > maxPixels) return false;
  let ended=false;
  for (let pos=8; pos < bytes.length;) {
    if (bytes.length-pos<12) return false;
    const end=pos+8+bytes.readUInt32BE(pos);
    const type=bytes.toString('latin1',pos+4,pos+8);
    if (end+4 > bytes.length ||
        (pos!==8 && type==='IHDR') ||
        crc32(bytes.subarray(pos+4,end)) !== bytes.readUInt32BE(end)) return false;
    if (type==='IEND') {
      if (end!==pos+8 || end+4!==bytes.length) return false;
      ended=true;
    }
    pos=end+4;
  }
  if (!ended) return false;
  const decoded = PNG.sync.read(bytes);
  return decoded.data.length === width*height*4;
}

function validJpeg(bytes) {
  if (bytes.length < 4 || bytes.readUInt16BE(0)!==0xffd8 ||
      bytes.readUInt16BE(bytes.length-2)!==0xffd9) return false;
  const {width,height,data} = jpeg.decode(bytes,{
    tolerantDecoding:false, maxResolutionInMP:maxPixels/1_000_000, maxMemoryUsageInMB:96
  });
  return width>0 && height>0 && data.length===width*height*4;
}

// Only public uploads use this policy. Private case files have separate rules.
export function validatePublicImage(image, poster, fail) {
  const message = poster ? '请上传完整可读取的较小 JPG 海报' :
    '请上传图片，使用完整可读取的较小 JPG 或 PNG 文件';
  if (typeof image!=='string' || image.length > (poster ? 30000 : 84000)) fail(400,message);
  const prefix=image.startsWith(jpgPrefix) ? jpgPrefix : pngPrefix;
  if (!image.startsWith(prefix) || (poster && prefix!==jpgPrefix)) fail(400,message);
  const payload=image.slice(prefix.length);
  const bytes=Buffer.from(payload,'base64');
  if (!bytes.length || bytes.toString('base64')!==payload) fail(400,message);
  try {
    if (prefix===jpgPrefix ? validJpeg(bytes) : validPng(bytes)) return;
  } catch {
    // A failed decode must never leak details of the input or decoder.
  }
  fail(400,message);
}

// Preserve the viewing direction, never copy the rest of EXIF (GPS, camera,
// timestamps or thumbnails). The result is a new TIFF with a single SHORT tag.
function directionOnly(tiff) {
  const order=tiff.toString('ascii',0,2);
  if (!['II','MM'].includes(order) || tiff.length<8) return null;
  const u16=i=>order==='II'?tiff.readUInt16LE(i):tiff.readUInt16BE(i);
  const offset=order==='II'?tiff.readUInt32LE(4):tiff.readUInt32BE(4);
  if (u16(2)!==42 || offset<8 || offset+2>tiff.length) return null;
  const count=u16(offset);
  for (let j=0,i=offset+2; j<count && i+12<=tiff.length; j++,i+=12) {
    if (u16(i)!==0x0112 || u16(i+2)!==3) continue;
    const value=u16(i+8);
    if (value<1 || value>8) return null;
    const result=Buffer.from('49492a0008000000010012010300010000000000000000000000','hex');
    result.writeUInt16LE(value,18);
    return result;
  }
  return null;
}

// Copy JPEG scan data verbatim, including byte stuffing and restart markers.
// A progressive file may have more APP or comment segments between scans.
const exif=Buffer.from('Exif\0\0');
function jpegWithoutMetadata(bytes) {
  if (bytes.readUInt16BE(0)!==0xffd8) return null;
  const parts=[bytes.subarray(0,2)];
  let i=2, scan=false, oriented=false;
  while(i<bytes.length) {
    const start=i;
    if (scan) {
      while(i<bytes.length) {
        if (bytes[i]!==255) {i++; continue;}
        const at=i;
        while(bytes[i]===255)i++;
        if (bytes[i]===0 || (bytes[i]>=0xd0 && bytes[i]<=0xd7)) {i++; continue;}
        i=at;
        break;
      }
      parts.push(bytes.subarray(start,i));
      scan=false;
      continue;
    }
    if(bytes[i]!==255)return null;
    while(bytes[i]===255)i++;
    const type=bytes[i++];
    if(type===0xd9) return i===bytes.length ? Buffer.concat([...parts,bytes.subarray(start,i)]) : null;
    const size=bytes.readUInt16BE(i), end=i+size;
    if(size<2 || end>bytes.length)return null;
    const body=bytes.subarray(i+2,end);
    if (type===0xe1 && !oriented && body.subarray(0,6).equals(exif)) {
      const tiff=directionOnly(body.subarray(6));
      if (tiff) {
        parts.push(Buffer.from([255,225,0,2+exif.length+tiff.length]),exif,tiff);
        oriented=true;
      }
    } else if (type===0xe0 && body.length>=14 && body.toString('latin1',0,5)==='JFIF\0') {
      // Keep JFIF density, discard any embedded preview pixels.
      parts.push(Buffer.from([255,224,0,16]),body.subarray(0,12),Buffer.alloc(2));
    } else if (type===0xee && body.length===12 && body.toString('latin1',0,5)==='Adobe') {
      parts.push(bytes.subarray(start,end));
    } else if (type!==0xfe && (type<0xe0 || type>0xef)) {
      parts.push(bytes.subarray(start,end));
    }
    scan=type===0xda;
    i=end;
  }
  return null;
}

const displayChunks=new Set(['IHDR','PLTE','IDAT','IEND','tRNS','cHRM','gAMA','sBIT','sRGB','bKGD','pHYs']);
function pngWithoutMetadata(bytes) {
  const parts=[bytes.subarray(0,8)];
  for(let i=8;i<bytes.length;){
    const end=i+8+bytes.readUInt32BE(i), type=bytes.toString('latin1',i+4,i+8);
    if (end+4>bytes.length)return null;
    if (displayChunks.has(type))parts.push(bytes.subarray(i,end+4));
    if (type==='eXIf') {
      const tiff=directionOnly(bytes.subarray(i+8,end));
      if (tiff) {
        const chunk=Buffer.alloc(tiff.length+12);
        chunk.writeUInt32BE(tiff.length);
        chunk.write('eXIf',4);
        tiff.copy(chunk,8);
        chunk.writeUInt32BE(crc32(chunk.subarray(4,-4)),chunk.length-4);
        parts.push(chunk);
      }
    }
    if (type==='IEND')return end+4===bytes.length?Buffer.concat(parts):null;
    i=end+4;
  }
  return null;
}

// Only public images pass here. Private evidence is never rewritten. Legacy
// reads also strip metadata, without decoding full-resolution pixels on each GET.
export function cleanPublicImage(image) {
  if (typeof image!=='string' || image.length>84000) return null;
  const jpg=image.startsWith(jpgPrefix), prefix=jpg?jpgPrefix:pngPrefix;
  if (!image.startsWith(prefix))return null;
  try {
    const bytes=Buffer.from(image.slice(prefix.length),'base64');
    const output=jpg?jpegWithoutMetadata(bytes):pngWithoutMetadata(bytes);
    return output ? prefix+output.toString('base64') : null;
  } catch { return null; }
}
