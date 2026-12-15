import { z } from 'zod'

export const STAGING_BRIDGE = 'https://staging-bridge.worldcoin.org'
export const BRIDGE_ORIGINS = ['https://bridge.worldcoin.org', STAGING_BRIDGE] as const

export const ReturnUrlSchema = z.string().max(2048).pipe(z.url())
	.transform(value => new URL(value))
	.refine(url => !url.username && !url.password && (
		url.protocol === 'https:' ||
		(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
	))
	.transform(url => url.href)

// Leave unrelated query parameters (e.g. Zoom attribution) out of the connector.
export const ConnectorParamsSchema = z.object({
	i: z.guid(),
	// A 32-byte key in standard base64, with or without its final padding character.
	k: z.string().regex(/^[A-Za-z0-9+/]{43}=?$/),
	b: z.string().optional().transform(value => (value || BRIDGE_ORIGINS[0]).replace(/\/$/, '')).pipe(z.enum(BRIDGE_ORIGINS)),
	t: z.enum(['wld', 'deepface']).default('wld'),
	return_to: z.literal('').transform(() => undefined).or(ReturnUrlSchema).optional(),
})
