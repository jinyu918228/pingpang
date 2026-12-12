// Proof stays inside the authenticated request, separate from publicly visible photos.
async function choose(count=1) {
  const res=await wx.chooseMedia({count,mediaType:['image'],sizeType:['compressed'],sourceType:['album','camera']});
  return res.tempFiles.map(f=>f.tempFilePath);
}
async function proof(count=1){
  const paths=await choose(count),files=[];
  for(const path of paths) {
    let compressed=path;
    for(const width of [1280,1000,800]){
      const out=await wx.compressImage({src:path,quality:70,compressedWidth:width});
      compressed=out.tempFilePath;
      if(wx.getFileSystemManager().statSync(compressed).size<=168000) break;
    }
    const value=wx.getFileSystemManager().readFileSync(compressed,'base64');
    if(value.length>230000) throw Error('图片较大，请裁剪后重试');
    files.push('data:image/'+(value.startsWith('iVBOR')?'png':'jpeg')+';base64,'+value);
  }
  return files;
}
async function upload(path) {
  const src=path||(await choose())[0];
  for(const compressedWidth of (path?[220,160,96]:[600,420,280])){
    const file=await wx.compressImage({src,quality:72,compressedWidth});
    const value=wx.getFileSystemManager().readFileSync(file.tempFilePath,'base64');
    if(value.length>83950)continue;
    if(value.startsWith('/9j/'))return 'data:image/jpeg;base64,'+value;
    if(value.startsWith('iVBORw0KGgo'))return 'data:image/png;base64,'+value;
  }
  throw Error('请选择尺寸较小的 JPG 或 PNG 图片');
}
module.exports={proof,upload};
