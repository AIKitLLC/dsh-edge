import { describe, expect, it } from 'vitest'
import { studioOrganizationsFromResult, studioProjectsFromResult, studioProjectWorkspacePath } from '../src/studio-directory.ts'

const result = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], isError: false })

describe('Studio directory projections', () => {
  it('projects organization rows from the MCP data envelope', () => {
    expect(studioOrganizationsFromResult(result({ data: [{ id: 1, name: 'Org One', publicId: 'org-one' }, { id: 2, name: 'Bad' }] }))).toEqual([
      { id: 1, name: 'Org One', publicId: 'org-one' }, { id: 2, name: 'Bad' },
    ])
  })
  it('projects safe project rows and rejects unsafe path segments', () => {
    const projects = studioProjectsFromResult(result({ data: [
      { id: 5, publicId: 'b00153f2-a54d-4989-a0a9-c8fc5920938b', title: '  Studio Project  ', status: 'ACTIVE' },
      { id: 6, publicId: '../escape', title: 'Unsafe' },
    ] }))
    expect(projects).toEqual([{ id: 5, publicId: 'b00153f2-a54d-4989-a0a9-c8fc5920938b', title: 'Studio Project', status: 'ACTIVE' }])
    expect(studioProjectWorkspacePath(projects[0]!.publicId)).toBe('/workspace/studio/b00153f2-a54d-4989-a0a9-c8fc5920938b')
  })
  it('throws on an MCP tool error instead of inventing a directory', () => {
    expect(() => studioOrganizationsFromResult({ content: [{ type: 'text', text: 'nope' }], isError: true })).toThrow('MCP tool error')
  })
})
