import { readFile } from 'node:fs/promises'
import { parse, type ParseError } from 'jsonc-parser'
import { describe, expect, it } from 'vitest'

async function readConfig(name: string): Promise<Record<string, unknown>> {
  const source = await readFile(new URL(`../${name}`, import.meta.url), 'utf8')
  const errors: ParseError[] = []
  const parsed = parse(source, errors) as Record<string, unknown>
  expect(errors).toEqual([])
  return parsed
}

describe('AI Kit Studio staging configuration', () => {
  it('keeps production and staging on separate Workers and hostnames', async () => {
    const production = await readConfig('wrangler.jsonc')
    const staging = await readConfig('wrangler.staging.jsonc')

    expect(production.name).toBe('dsh-edge')
    expect(staging.name).toBe('aikit-dsh-edge-staging')
    expect(production.routes).toEqual([{ pattern: 'dsh.ai-kit.net', custom_domain: true }])
    expect(staging.routes).toEqual([{ pattern: 'dsh-staging.ai-kit.net', custom_domain: true }])
    expect(staging.workers_dev).toBe(true)
    expect(staging.durable_objects).toEqual(production.durable_objects)
    expect(staging.assets).toEqual(production.assets)
  })
})
