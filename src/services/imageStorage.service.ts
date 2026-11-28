import fs from 'fs';
import path from 'path';

// Resolve public/uploads across both development (src) and production (dist)
const UPLOAD_DIR = path.resolve(__dirname, '../../public/uploads');

try {
  if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  }
} catch (e) {
  console.error('[ImageStorage] Failed to initialize upload dir:', e);
}

const EXTENSION_MAP: Record<string, string> = {
  jpeg: 'jpg',
  jpg: 'jpg',
  png: 'png',
  webp: 'webp',
  gif: 'gif',
  avif: 'avif',
  heic: 'jpg',
  jfif: 'jpg',
};

/**
 * Detects image extension from magic bytes if no MIME header is present.
 */
function detectExtensionFromBuffer(buf: Buffer): string {
  if (buf.length < 12) return 'jpg';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return 'jpg';
}

/**
 * Saves a base64 image data URI or buffer to the server's public/uploads directory.
 * If already an HTTP/HTTPS or relative /uploads/ URL, returns it unmodified.
 */
export function saveBase64Image(
  imageStr: string,
  hostHeader?: string,
  protocol: string = 'https'
): string {
  if (!imageStr || typeof imageStr !== 'string') return '';

  const trimmed = imageStr.trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('/uploads/')) {
    return trimmed;
  }

  // Base64 Data URI matching: data:image/png;base64,...
  const match = trimmed.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
  let ext = 'jpg';
  let base64Content = '';

  if (match) {
    const rawExt = match[1].toLowerCase();
    if (rawExt.includes('svg')) {
      throw new Error('SVG image uploads are not supported. Please upload JPG, PNG, or WebP images.');
    }
    ext = EXTENSION_MAP[rawExt] || 'jpg';
    base64Content = match[2];
  } else if (trimmed.length > 100 && !trimmed.includes(' ') && /^[A-Za-z0-9+/=]+$/.test(trimmed.slice(0, 50))) {
    // Plain base64 string without data: header
    base64Content = trimmed;
  } else {
    // Unrecognized string, return as is
    return trimmed;
  }

  try {
    if (!fs.existsSync(UPLOAD_DIR)) {
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    }

    const buffer = Buffer.from(base64Content, 'base64');
    if (!match) {
      ext = detectExtensionFromBuffer(buffer);
    }

    const filename = `img_${Date.now()}_${Math.floor(100000 + Math.random() * 900000)}.${ext}`;
    const filePath = path.join(UPLOAD_DIR, filename);

    fs.writeFileSync(filePath, buffer);

    // If hostHeader is provided, return absolute URL, otherwise relative /uploads/
    if (hostHeader) {
      return `${protocol}://${hostHeader}/uploads/${filename}`;
    }
    return `/uploads/${filename}`;
  } catch (err) {
    console.error('[ImageStorage] Failed to save base64 image:', err);
    throw new Error('Failed to store uploaded image on server.');
  }
}

/**
 * Processes an array of images:
 * - Persists any base64 data URIs to local storage
 * - Retains ONLY uploaded and valid image links
 * - Eliminates duplicate or invalid URLs
 */
export function processUploadedImages(
  images: any[],
  hostHeader?: string,
  protocol: string = 'https'
): string[] {
  if (!Array.isArray(images)) return [];

  const processed = images
    .filter((img) => typeof img === 'string' && img.trim().length > 0)
    .map((img) => saveBase64Image(img, hostHeader, protocol))
    .filter((img) => img.length > 0);

  // Return strictly only unique photos that were uploaded
  return Array.from(new Set(processed));
}
