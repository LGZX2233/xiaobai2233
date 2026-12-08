const limit = 512 * 1024;
const imageType = /^image\/(?:png|webp|jpeg|svg\+xml)$/i;

// Store FileReader's base64 representation. Measure the original bytes, including
// padding, and only use these URLs as the src of an image element.
export function validLocalImage(value) {
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(limit / 3) + 32) return false;
  const comma = value.indexOf(',');
  if (comma < 0 || !/^data:image\/(?:png|webp|jpeg|svg\+xml);base64$/i.test(value.slice(0, comma))) return false;
  const body = value.slice(comma + 1);
  if (!body.length || body.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return false;
  const padding = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
  return body.length * 3 / 4 - padding <= limit;
}

export async function readLocalImage(file) {
  if (!file || !imageType.test(file.type)) throw Error('请选择 PNG、WebP、JPEG 或 SVG 图片。');
  if (!file.size || file.size > limit) throw Error('请选择非空且不超过 512 KB 的图片。');
  const value = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reader.onabort = () => reject(Error('图片读取失败，请重新选择。'));
    reader.readAsDataURL(file);
  });
  if (!validLocalImage(value)) throw Error('图片格式无效，请重新选择。');
  return value;
}
