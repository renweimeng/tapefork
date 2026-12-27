import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { strict as assert } from 'node:assert'
const require = createRequire(import.meta.url)
export const specs = {
  package_version: {
    type: 'object',
    properties: { pkg: { type: 'string', enum: ['openai', '@anthropic-ai/sdk'] } },
    additionalProperties: false,
    required: ['pkg'],
  },
  package_license: {
    type: 'object',
    properties: { pkg: { type: 'string', enum: ['openai', '@anthropic-ai/sdk'] } },
    additionalProperties: false,
    required: ['pkg'],
  },
}
export function inspectPackage(name, { pkg }) {
  assert(Object.hasOwn(specs, name))
  assert(specs[name].properties.pkg.enum.includes(pkg))
  let dir = dirname(require.resolve(pkg))
  for (let i = 0; i < 6; i++, dir = dirname(dir)) {
    let data
    try {
      data = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    } catch {
      continue
    }
    if (data.name === pkg) {
      const out = name === 'package_version' ? data.version : data.license
      assert.equal(typeof out, 'string')
      return out
    }
  }
  throw Error('manifest unavailable')
}
