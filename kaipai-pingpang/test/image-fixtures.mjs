// A one-pixel grayscale JPEG with no user data.
export const jpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z';

// Use a JPEG comment to reach a precise base64 length without changing the image.
export function sizedJpeg(length) {
  const [prefix,data]=jpeg.split(',');
  const bytes=Buffer.from(data,'base64');
  const n=(length-prefix.length-1)/4*3-bytes.length-4;
  if (!Number.isInteger(n) || n<0 || n>65533) throw Error('无效的测试图片长度');
  return prefix+','+Buffer.concat([bytes.subarray(0,2),
    Buffer.from([0xff,0xfe,(n+2)>>8,(n+2)&255]),Buffer.alloc(n,32),bytes.subarray(2)]).toString('base64');
}
