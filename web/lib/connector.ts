import type { z } from 'zod'
import { ConnectorParamsSchema, ReturnUrlSchema } from '../schemas/connector'

export { BRIDGE_ORIGINS, STAGING_BRIDGE } from '../schemas/connector'

const ConnectorSchema = ConnectorParamsSchema.transform(({ t, i, k, b, return_to }) => ({
	type: t,
	requestId: i,
	key: decodeBase64(k, 32),
	bridgeUrl: b,
	returnUrl: return_to,
}))
export type Connector = z.infer<typeof ConnectorSchema>

export function decodeBase64(value: unknown, maxBytes: number): Uint8Array<ArrayBuffer> {
	if (
		typeof value !== 'string' ||
		value.length > Math.ceil(maxBytes / 3) * 4 ||
		!/^[A-Za-z0-9+/]*={0,2}$/.test(value)
	)
		throw new Error('Invalid bridge encoding.')
	let raw: string
	try {
		raw = atob(value)
	} catch {
		throw new Error('Invalid bridge encoding.')
	}
	if (raw.length > maxBytes) throw new Error('Bridge payload is too large.')
	return Uint8Array.from(raw, char => char.charCodeAt(0))
}
export function returnUrl(value: string | null | undefined): string | undefined {
	if (!value) return undefined
	const parsed = ReturnUrlSchema.safeParse(value)
	if (!parsed.success) throw new Error('Invalid return URL.')
	return parsed.data
}
export function hasConnector(href: string): boolean {
	const params = new URL(href).searchParams
	return params.has('i') || params.has('k')
}
export function parseConnector(href: string): Connector | null {
	const params = new URL(href).searchParams
	if (!params.has('i') && !params.has('k')) return null
	for (const name of Object.keys(ConnectorParamsSchema.shape))
		if (params.getAll(name).length > 1) throw new Error('Duplicate connector parameters.')

	const parsed = ConnectorSchema.safeParse(Object.fromEntries(params))
	if (!parsed.success) throw new Error('Invalid World ID connector link.')
	return parsed.data
}
