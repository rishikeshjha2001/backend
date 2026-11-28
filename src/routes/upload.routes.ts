import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.middleware';
import { saveBase64Image, processUploadedImages } from '../services/imageStorage.service';

const router = Router();

/**
 * POST /api/v1/upload
 * Handles base64 data URLs or standard image URLs for authenticated users/partners.
 * Supports single `{ image: string }` or multiple `{ images: string[] }`.
 */
router.post('/', requireAuth, async (req: Request, res: Response) => {
  try {
    const host = req.get('host') || 'happylokam.com';
    const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';

    const { image, images, file } = req.body;

    // Handle batch upload
    if (Array.isArray(images) && images.length > 0) {
      const savedUrls = processUploadedImages(images, host, protocol);
      return res.status(200).json({
        success: true,
        urls: savedUrls,
        url: savedUrls[0] || null,
        count: savedUrls.length,
        message: `${savedUrls.length} image(s) processed successfully`,
      });
    }

    const singleImage = image || file;
    if (!singleImage || typeof singleImage !== 'string') {
      return res.status(400).json({ success: false, error: 'No image data provided. Provide base64 or URL.' });
    }

    const savedUrl = saveBase64Image(singleImage, host, protocol);

    return res.status(200).json({
      success: true,
      url: savedUrl,
      relativePath: savedUrl.startsWith('http') ? new URL(savedUrl).pathname : savedUrl,
      message: 'Image uploaded and processed successfully',
    });
  } catch (error: any) {
    console.error('Image upload error:', error);
    const msg = String(error?.message || 'Image upload failed');
    const status = msg.includes('SVG') || msg.includes('Invalid') ? 400 : 500;
    return res.status(status).json({ success: false, error: msg });
  }
});

export default router;
