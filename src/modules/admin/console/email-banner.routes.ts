import type { FastifyInstance } from 'fastify';
import { ApiError } from '../../../utils/api-error';
import { loadBanner } from './announcement-email';

// Public: mail clients download uploaded announcement banners without a session
export async function emailBannerRoutes(app: FastifyInstance) {
  app.get<{ Params: { ref: string } }>('/:ref', { config: { rateLimit: false } }, async (req, reply) => {
    const banner = await loadBanner(req.params.ref);
    if (!banner) throw ApiError.notFound('Image not found');
    return reply
      .type(banner.mime)
      .header('Cache-Control', 'public, max-age=86400')
      .header('Cross-Origin-Resource-Policy', 'cross-origin')
      .send(banner.image);
  });
}