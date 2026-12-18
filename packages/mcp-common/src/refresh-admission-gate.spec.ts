import { OAuthError as ProviderOAuthError } from '@cloudflare/workers-oauth-provider'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { withRefreshAdmission } from './refresh-admission-gate'

let grantSequence = 0

function nextGrant() {
	return { userId: 'user-1', grantId: `grant-${++grantSequence}` }
}

function createMemoryKv(): KVNamespace & { store: Map<string, string> } {
	const store = new Map<string, string>()
	return {
		store,
		async get(key: string, type?: string) {
			const value = store.get(key)
			if (value === undefined) return null
			return type === 'json' ? JSON.parse(value) : value
		},
		async put(key: string, value: string) {
			store.set(key, value)
		},
		async delete(key: string) {
			store.delete(key)
		},
	} as unknown as KVNamespace & { store: Map<string, string> }
}

afterEach(() => {
	vi.restoreAllMocks()
})

describe('withRefreshAdmission', () => {
	it('allows different grants to proceed independently', async () => {
		const kv = createMemoryKv()
		const refresh = vi.fn(async (value: string) => value)

		const results = await Promise.all([
			withRefreshAdmission(kv, nextGrant(), () => refresh('first')),
			withRefreshAdmission(kv, nextGrant(), () => refresh('second')),
		])

		expect(results).toEqual(['first', 'second'])
		expect(refresh).toHaveBeenCalledTimes(2)
	})

	it('sheds concurrent refreshes for the same grant with 429 temporarily_unavailable', async () => {
		const kv = createMemoryKv()
		const identity = nextGrant()
		let releaseRefresh!: () => void
		const refreshStarted = new Promise<void>((resolve) => {
			releaseRefresh = resolve
		})
		const refresh = vi.fn(async () => {
			await refreshStarted
			return 'refreshed'
		})

		const first = withRefreshAdmission(kv, identity, refresh)
		const second = withRefreshAdmission(kv, identity, refresh)

		await expect(second).rejects.toSatisfy((err: unknown) => {
			expect(err).toBeInstanceOf(ProviderOAuthError)
			const oauthErr = err as ProviderOAuthError
			expect(oauthErr.code).toBe('temporarily_unavailable')
			expect(oauthErr.statusCode).toBe(429)
			expect(Number(oauthErr.headers?.['Retry-After'])).toBeGreaterThanOrEqual(1)
			return true
		})

		releaseRefresh()
		await expect(first).resolves.toBe('refreshed')
		expect(refresh).toHaveBeenCalledTimes(1)
	})

	it('retains a tombstone after a successful refresh so immediate retries do not re-rotate', async () => {
		const kv = createMemoryKv()
		const identity = nextGrant()
		const refresh = vi.fn(async () => 'ok')

		await expect(withRefreshAdmission(kv, identity, refresh)).resolves.toBe('ok')
		await expect(withRefreshAdmission(kv, identity, refresh)).rejects.toMatchObject({
			code: 'temporarily_unavailable',
			statusCode: 429,
		})
		expect(refresh).toHaveBeenCalledTimes(1)
	})

	it('rejects a cross-isolate loser when another owner wins the KV claim during settle', async () => {
		const kv = createMemoryKv()
		const identity = nextGrant()
		const originalPut = kv.put.bind(kv)
		vi.spyOn(kv, 'put').mockImplementation(async (key, value) => {
			await originalPut(key, value)
			kv.store.set(
				key,
				JSON.stringify({
					owner: 'other-isolate-owner',
					blockedUntil: Date.now() + 15_000,
				})
			)
		})
		const refresh = vi.fn(async () => 'must-not-run')

		await expect(withRefreshAdmission(kv, identity, refresh)).rejects.toMatchObject({
			code: 'temporarily_unavailable',
			statusCode: 429,
		})
		expect(refresh).not.toHaveBeenCalled()
	})

	it('ignores malformed external KV state and replaces it with a valid claim', async () => {
		const kv = createMemoryKv()
		const identity = nextGrant()
		await kv.put(
			`oauth:refresh-admission:v1:${identity.userId}:${identity.grantId}`,
			JSON.stringify({ owner: 42, blockedUntil: 'never' })
		)

		await expect(withRefreshAdmission(kv, identity, async () => 'refreshed')).resolves.toBe(
			'refreshed'
		)
	})

	it('fails closed when a KV claim cannot be written', async () => {
		const kv = createMemoryKv()
		vi.spyOn(kv, 'put').mockRejectedValueOnce(new Error('KV unavailable'))
		const refresh = vi.fn(async () => 'must-not-run')

		await expect(withRefreshAdmission(kv, nextGrant(), refresh)).rejects.toMatchObject({
			code: 'temporarily_unavailable',
			statusCode: 429,
			headers: { 'Retry-After': '30' },
		})
		expect(refresh).not.toHaveBeenCalled()
	})

	it('releases admission after any callback error so retries can proceed', async () => {
		const kv = createMemoryKv()
		const identity = nextGrant()

		await expect(
			withRefreshAdmission(kv, identity, async () => {
				throw new ProviderOAuthError('temporarily_unavailable', {
					description: 'upstream timeout',
					statusCode: 503,
				})
			})
		).rejects.toMatchObject({ code: 'temporarily_unavailable', statusCode: 503 })

		await expect(withRefreshAdmission(kv, identity, async () => 'retry succeeded')).resolves.toBe(
			'retry succeeded'
		)
	})
})
