import { OAuthError as ProviderOAuthError } from '@cloudflare/workers-oauth-provider'
import { z } from 'zod'

const ADMISSION_PREFIX = 'oauth:refresh-admission:v1'
const ADMISSION_WINDOW_MS = 15_000
const ADMISSION_TTL_SECONDS = 60
const CLAIM_SETTLE_MS = 100

const localBlocks = new Map<string, number>()

const AdmissionRecord = z.object({
	owner: z.string().min(1),
	blockedUntil: z.number().finite(),
})

type AdmissionRecord = z.infer<typeof AdmissionRecord>

function admissionKey(userId: string, grantId: string): string {
	return `${ADMISSION_PREFIX}:${userId}:${grantId}`
}

function retryAfter(blockedUntil: number): string {
	return String(Math.max(1, Math.ceil((blockedUntil - Date.now()) / 1000)))
}

function rejectAdmission(blockedUntil: number): never {
	throw new ProviderOAuthError('temporarily_unavailable', {
		description: 'Token refresh is already in progress; retry shortly',
		statusCode: 429,
		headers: { 'Retry-After': retryAfter(blockedUntil) },
	})
}

async function readAdmission(kv: KVNamespace, key: string): Promise<AdmissionRecord | null> {
	try {
		const parsed = AdmissionRecord.safeParse(await kv.get(key, 'json'))
		return parsed.success ? parsed.data : null
	} catch (error) {
		console.warn('Refresh admission: failed to read KV claim', error)
		return null
	}
}

async function releaseAdmission(kv: KVNamespace, key: string, owner: string): Promise<void> {
	localBlocks.delete(key)
	const current = await readAdmission(kv, key)
	if (current?.owner !== owner) {
		return
	}
	try {
		await kv.delete(key)
	} catch (error) {
		console.warn('Refresh admission: failed to release KV claim', error)
	}
}

export async function withRefreshAdmission<T>(
	kv: KVNamespace,
	grant: { userId: string; grantId: string },
	refresh: () => Promise<T>
): Promise<T> {
	const key = admissionKey(grant.userId, grant.grantId)
	const now = Date.now()
	const localBlockedUntil = localBlocks.get(key)
	if (localBlockedUntil && localBlockedUntil > now) {
		rejectAdmission(localBlockedUntil)
	}
	if (localBlockedUntil) {
		localBlocks.delete(key)
	}

	const blockedUntil = now + ADMISSION_WINDOW_MS
	localBlocks.set(key, blockedUntil)

	const owner = crypto.randomUUID()
	const existing = await readAdmission(kv, key)
	if (existing && existing.blockedUntil > Date.now()) {
		localBlocks.set(key, existing.blockedUntil)
		rejectAdmission(existing.blockedUntil)
	}

	try {
		await kv.put(key, JSON.stringify({ owner, blockedUntil } satisfies AdmissionRecord), {
			expirationTtl: ADMISSION_TTL_SECONDS,
		})
	} catch (error) {
		localBlocks.delete(key)
		console.warn('Refresh admission: failed to write KV claim', error)
		rejectAdmission(Date.now() + 30_000)
	}

	await new Promise((resolve) => {
		setTimeout(resolve, CLAIM_SETTLE_MS)
	})
	const settled = await readAdmission(kv, key)
	if (settled?.owner !== owner || settled.blockedUntil <= Date.now()) {
		localBlocks.set(key, settled?.blockedUntil ?? blockedUntil)
		rejectAdmission(settled?.blockedUntil ?? blockedUntil)
	}

	try {
		return await refresh()
	} catch (error) {
		await releaseAdmission(kv, key, owner)
		throw error
	}
}
