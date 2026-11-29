import type { MetadataRoute } from 'next';

/**
 * Instruct search engines and AI crawlers not to index private tenant app routes
 * on vigil.bitgard.tech so public SEO/GEO equity consolidates on bitgard.tech/products/vigil.
 */
export default function robots(): MetadataRoute.Robots {
    return {
        rules: [
            {
                userAgent: '*',
                disallow: '/',
            },
        ],
    };
}
