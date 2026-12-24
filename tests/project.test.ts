import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { analyzeText } from '../src/core/analyze'
import { getCandidateScanner } from '../src/core/scanner'
import { type TailwindProject, TailwindProjectManager } from '../src/tailwind/project'

const fixtureRoot = path.resolve('tests/fixtures/tailwind-v4')
const monorepoRoot = path.resolve('tests/fixtures/tailwind-monorepo')
const brokenFixtureRoot = path.resolve('tests/fixtures/tailwind-v4-broken')
const ambiguousFixtureRoot = path.resolve('tests/fixtures/tailwind-v4-ambiguous')
const prefixFixtureRoot = path.resolve('tests/fixtures/tailwind-v4-prefix')
const temporaryDirectories: string[] = []
const tailwindV4VersionPattern = /^4\./

function requireProject(project: TailwindProject | null): TailwindProject {
  if (!project) {
    throw new Error('Expected Tailwind project to load')
  }
  return project
}

async function createV4Project(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'tailwind-v4-'))
  temporaryDirectories.push(root)
  await mkdir(path.join(root, 'node_modules'), { recursive: true })
  const require = createRequire(path.resolve('package.json'))
  await symlink(
    path.dirname(require.resolve('tailwindcss/package.json')),
    path.join(root, 'node_modules/tailwindcss'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  await writeFile(path.join(root, 'package.json'), '{"private":true}')
  return root
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  )
})

describe('TailwindProjectManager', () => {
  it('loads the nearest Tailwind v4 project and validates project-defined classes', async () => {
    const manager = new TailwindProjectManager()
    const project = requireProject(
      await manager.getProject(path.join(fixtureRoot, 'src/component.js')),
    )

    expect(project?.root).toBe(fixtureRoot)
    expect(project?.version).toMatch(tailwindV4VersionPattern)
    expect(project?.entrypoint).toBe(path.join(fixtureRoot, 'src/app.css'))

    const valid = project?.validator?.getValidCandidates([
      'flex',
      'bg-brand',
      'project-card',
      'app-shell',
      'hocus:project-card',
      'tablet:project-card',
      '@card:project-card',
      'w-[317px]',
      'extensionless-pcss',
      'ignored-legacy-anchor',
      'not-a-real-tailwind-class',
    ])

    expect(valid).toEqual(
      new Set([
        'flex',
        'bg-brand',
        'project-card',
        'app-shell',
        'hocus:project-card',
        'tablet:project-card',
        '@card:project-card',
        'w-[317px]',
        'extensionless-pcss',
      ]),
    )
  })

  it('uses @import tailwindcss as the v4 anchor instead of Tailwind-looking CSS heuristics', async () => {
    const manager = new TailwindProjectManager()
    const project = requireProject(
      await manager.getProject(path.join(fixtureRoot, 'src/component.js')),
    )

    expect(project?.entrypoint).toBe(path.join(fixtureRoot, 'src/app.css'))
    expect(
      project?.validator?.getValidCandidates(['project-card', 'ignored-legacy-anchor']),
    ).toEqual(new Set(['project-card']))
  })

  it.each(['tailwindcss/utilities.css', 'tailwindcss/utilities'])(
    'loads split imports with %s and no Preflight',
    async (utilities) => {
      const root = await createV4Project()
      const stylesheet = path.join(root, 'styles.css')
      await writeFile(
        stylesheet,
        `@import "tailwindcss/theme.css" layer(theme);
         @import "${utilities}" layer(utilities);`,
      )
      const manager = new TailwindProjectManager()
      const project = requireProject(await manager.getProject(path.join(root, 'App.tsx'), root))

      expect(project.entrypoint).toBe(stylesheet)
      expect(
        project.validator.getValidCandidates(['flex', 'md:hover:bg-red-500', 'custom']),
      ).toEqual(new Set(['flex', 'md:hover:bg-red-500']))
    },
  )

  it.each(['tailwindcss/theme.css', 'tailwindcss/preflight.css'])(
    'ignores a standalone %s import',
    async (stylesheet) => {
      const root = await createV4Project()
      await writeFile(path.join(root, 'styles.css'), `@import "${stylesheet}";`)
      const manager = new TailwindProjectManager()
      await expect(manager.getProject(path.join(root, 'App.tsx'), root)).resolves.toBeNull()
    },
  )

  it('feeds project-defined Tailwind classes through the normal highlighting pipeline', async () => {
    const manager = new TailwindProjectManager()
    const project = requireProject(
      await manager.getProject(path.join(fixtureRoot, 'src/component.js')),
    )
    const scanner = await getCandidateScanner()
    const text = `<div className="project-card hocus:bg-brand tablet:project-card @card:project-card plain-custom" />`
    const spans = analyzeText(
      text,
      { classAttributes: ['className'], classFunctions: [] },
      scanner,
      project.validator,
    )
    const highlighted = spans.map((span) => ({
      value: text.slice(span.start, span.end),
      group: span.group,
    }))

    expect(highlighted).toContainEqual({ value: 'project-card', group: 'utility' })
    expect(highlighted).toContainEqual({ value: 'hocus:', group: 'variant' })
    expect(highlighted).toContainEqual({ value: 'bg-brand', group: 'utility' })
    expect(highlighted).toContainEqual({ value: 'tablet:', group: 'breakpoint' })
    expect(highlighted).toContainEqual({ value: '@card:', group: 'breakpoint' })
    expect(highlighted.some(({ value }) => value.includes('plain-custom'))).toBe(false)
  })

  it('classifies opt-in variant families through the Tailwind design system', async () => {
    const manager = new TailwindProjectManager()
    const project = requireProject(
      await manager.getProject(path.join(fixtureRoot, 'src/component.js')),
    )
    const validator = project.validator

    expect(validator.classifyVariant('[&>svg]')).toBe('arbitraryVariant')
    expect(validator.classifyVariant('group-hover')).toBe('relationshipVariant')
    expect(validator.classifyVariant('*')).toBe('relationshipVariant')
    expect(validator.classifyVariant('**')).toBe('relationshipVariant')
    expect(validator.classifyVariant('data-[state=open]')).toBe('attributeVariant')
    expect(validator.classifyVariant('open')).toBe('attributeVariant')
    expect(validator.classifyVariant('rtl')).toBe('attributeVariant')
    expect(validator.classifyVariant('ltr')).toBe('attributeVariant')
    expect(validator.classifyVariant('inert')).toBe('attributeVariant')
    expect(validator.classifyVariant('before')).toBe('pseudoElementVariant')
    expect(validator.classifyVariant('details-content')).toBe('pseudoElementVariant')
    expect(validator.classifyVariant('dark')).toBe('environmentVariant')
    expect(validator.classifyVariant('supports-[display:grid]')).toBe('environmentVariant')
    expect(validator.classifyVariant('hover')).toBeNull()

    expect(validator.isBreakpointVariant('@[20rem]')).toBe(true)
    expect(validator.isBreakpointVariant('@min-[20rem]')).toBe(true)
    expect(validator.isBreakpointVariant('@max-[20rem]/card')).toBe(true)
    expect(validator.isBreakpointVariant('@[calc(40rem/2)]')).toBe(true)
    expect(validator.isBreakpointVariant('@min-[calc(40rem/2)]')).toBe(true)
    expect(validator.isBreakpointVariant('@max-[calc(40rem/2)]/card')).toBe(true)
  })

  it('refreshes real Tailwind classifications and validity after custom-variant CSS edits', async () => {
    const root = await createV4Project()
    const stylesheet = path.join(root, 'app.css')
    const document = path.join(root, 'component.tsx')
    await writeFile(stylesheet, '@import "tailwindcss";')
    const manager = new TailwindProjectManager()
    const original = requireProject(await manager.getProject(document, root)).validator
    expect(original.classifyVariant('group-hover')).toBe('relationshipVariant')
    expect(original.classifyVariant('active-true')).toBeNull()
    expect(original.getValidCandidates(['active-true:flex'])).toEqual(new Set())

    await writeFile(
      stylesheet,
      '@import "tailwindcss";\n@custom-variant group-hover (&:focus);\n@custom-variant active-true (&:active);',
    )
    manager.invalidateAll()
    const updated = requireProject(await manager.getProject(document, root)).validator
    expect(updated).not.toBe(original)
    expect(updated.classifyVariant('group-hover')).toBeNull()
    expect(updated.getValidCandidates(['active-true:flex'])).toEqual(new Set(['active-true:flex']))

    await writeFile(stylesheet, '@import "tailwindcss";')
    manager.invalidateAll()
    const restored = requireProject(await manager.getProject(document, root)).validator
    expect(restored).not.toBe(updated)
    expect(restored.classifyVariant('group-hover')).toBe('relationshipVariant')
    expect(restored.getValidCandidates(['active-true:flex'])).toEqual(new Set())
  })

  it('uses the project prefix as syntax instead of treating it as a variant', async () => {
    const manager = new TailwindProjectManager()
    const project = requireProject(
      await manager.getProject(path.join(prefixFixtureRoot, 'src/component.js')),
    )
    const scanner = await getCandidateScanner()

    expect(project?.validator.getPrefix()).toBe('tw')
    expect(
      project?.validator.getValidCandidates(['tw:flex', 'tw:hover:bg-red-500', 'bg-red-500']),
    ).toEqual(new Set(['tw:flex', 'tw:hover:bg-red-500']))

    const text = `<div className="tw:hover:bg-red-500 tw:active-true:bg-red-500 bg-red-500" />`
    const highlighted = analyzeText(
      text,
      { classAttributes: ['className'], classFunctions: [] },
      scanner,
      project.validator,
    ).map((span) => ({
      value: text.slice(span.start, span.end),
      group: span.group,
    }))

    expect(highlighted).toContainEqual({ value: 'tw:', group: 'prefix' })
    expect(highlighted).toContainEqual({ value: 'hover:', group: 'variant' })
    expect(highlighted).toContainEqual({ value: 'active-true:', group: 'unresolvedVariant' })
    expect(
      highlighted.some(({ value, group }) => value === 'bg-red-500' && group === 'nonTailwind'),
    ).toBe(false)
  })

  it('keeps multiple Tailwind entrypoints in one package isolated', async () => {
    const manager = new TailwindProjectManager()
    const siteProject = await manager.getProject(path.join(fixtureRoot, 'src/component.js'))
    const adminProject = await manager.getProject(path.join(fixtureRoot, 'src/admin/component.js'))

    expect(siteProject?.entrypoint).toBe(path.join(fixtureRoot, 'src/app.css'))
    expect(adminProject?.entrypoint).toBe(path.join(fixtureRoot, 'src/admin/admin.css'))

    expect(siteProject?.validator?.getValidCandidates(['project-card', 'admin-card'])).toEqual(
      new Set(['project-card']),
    )
    expect(adminProject?.validator?.getValidCandidates(['project-card', 'admin-card'])).toEqual(
      new Set(['admin-card']),
    )
  })

  it('returns null instead of guessing between equally close Tailwind roots', async () => {
    const manager = new TailwindProjectManager()
    const project = await manager.getProject(
      path.join(ambiguousFixtureRoot, 'src/shared/component.js'),
      ambiguousFixtureRoot,
    )

    expect(project).toBeNull()
  })

  it('uses the nearest package boundary in a monorepo', async () => {
    const manager = new TailwindProjectManager()
    const siteRoot = path.join(monorepoRoot, 'packages/site')
    const adminRoot = path.join(monorepoRoot, 'packages/admin')
    const siteProject = await manager.getProject(path.join(siteRoot, 'src/component.js'))
    const adminProject = await manager.getProject(path.join(adminRoot, 'src/component.js'))

    expect(siteProject?.root).toBe(siteRoot)
    expect(adminProject?.root).toBe(adminRoot)
    expect(siteProject?.validator?.getValidCandidates(['site-only', 'admin-only'])).toEqual(
      new Set(['site-only']),
    )
    expect(adminProject?.validator?.getValidCandidates(['site-only', 'admin-only'])).toEqual(
      new Set(['admin-only']),
    )
  })

  it('invalidates only the Tailwind package containing a changed stylesheet', async () => {
    const manager = new TailwindProjectManager()
    const siteRoot = path.join(monorepoRoot, 'packages/site')
    const adminRoot = path.join(monorepoRoot, 'packages/admin')
    const siteDocument = path.join(siteRoot, 'src/component.js')
    const adminDocument = path.join(adminRoot, 'src/component.js')
    const siteProject = requireProject(await manager.getProject(siteDocument, monorepoRoot))
    const adminProject = requireProject(await manager.getProject(adminDocument, monorepoRoot))

    manager.invalidatePath(path.join(siteRoot, 'src/app.css'))

    const refreshedSite = requireProject(await manager.getProject(siteDocument, monorepoRoot))
    const preservedAdmin = requireProject(await manager.getProject(adminDocument, monorepoRoot))

    expect(refreshedSite.validator).not.toBe(siteProject.validator)
    expect(preservedAdmin.validator).toBe(adminProject.validator)
  })

  it('invalidates a project when a loaded stylesheet outside its package changes', async () => {
    const manager = new TailwindProjectManager()
    const siteRoot = path.join(monorepoRoot, 'packages/site')
    const adminRoot = path.join(monorepoRoot, 'packages/admin')
    const siteDocument = path.join(siteRoot, 'src/component.js')
    const adminDocument = path.join(adminRoot, 'src/component.js')
    const siteProject = requireProject(await manager.getProject(siteDocument, monorepoRoot))
    const adminProject = requireProject(await manager.getProject(adminDocument, monorepoRoot))

    expect(siteProject.validator.getValidCandidates(['shared-site-only'])).toEqual(
      new Set(['shared-site-only']),
    )

    manager.invalidatePath(path.join(monorepoRoot, 'shared.css'))

    const refreshedSite = requireProject(await manager.getProject(siteDocument, monorepoRoot))
    const preservedAdmin = requireProject(await manager.getProject(adminDocument, monorepoRoot))

    expect(refreshedSite.validator).not.toBe(siteProject.validator)
    expect(preservedAdmin.validator).toBe(adminProject.validator)
  })

  it('retries a failed project when a previously missing external stylesheet is created', async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), 'tailwind-external-stylesheet-'))
    temporaryDirectories.push(workspaceRoot)
    const siteRoot = path.join(workspaceRoot, 'site')
    const sourceRoot = path.join(siteRoot, 'src')
    const tailwindDirectory = path.join(siteRoot, 'node_modules/tailwindcss')
    await mkdir(sourceRoot, { recursive: true })
    await mkdir(path.dirname(tailwindDirectory), { recursive: true })

    const require = createRequire(path.resolve('package.json'))
    await symlink(
      path.dirname(require.resolve('tailwindcss/package.json')),
      tailwindDirectory,
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    await writeFile(path.join(siteRoot, 'package.json'), '{"private":true}')
    await writeFile(
      path.join(sourceRoot, 'app.css'),
      '@import "tailwindcss";\n@import "../../shared.css";',
    )

    const document = path.join(sourceRoot, 'component.tsx')
    const sharedStylesheet = path.join(workspaceRoot, 'shared.css')
    const manager = new TailwindProjectManager()

    const warn = console.warn
    console.warn = () => {}
    try {
      await expect(manager.getProject(document, workspaceRoot)).resolves.toBeNull()
    } finally {
      console.warn = warn
    }

    await writeFile(sharedStylesheet, '@utility external-shared { display: inline-flex; }')
    manager.invalidatePath(sharedStylesheet)

    const project = requireProject(await manager.getProject(document, workspaceRoot))
    expect(project.validator.getValidCandidates(['external-shared'])).toEqual(
      new Set(['external-shared']),
    )
  })

  it('retries a failed cross-package project when a stylesheet appears under a known package', async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), 'tailwind-cross-package-'))
    temporaryDirectories.push(workspaceRoot)
    const packageARoot = path.join(workspaceRoot, 'a')
    const packageBRoot = path.join(workspaceRoot, 'b')
    const tailwindDirectory = path.join(workspaceRoot, 'node_modules/tailwindcss')
    await mkdir(path.join(packageARoot, 'src'), { recursive: true })
    await mkdir(path.join(packageBRoot, 'src'), { recursive: true })
    await mkdir(path.dirname(tailwindDirectory), { recursive: true })

    const require = createRequire(path.resolve('package.json'))
    await symlink(
      path.dirname(require.resolve('tailwindcss/package.json')),
      tailwindDirectory,
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    await writeFile(path.join(packageARoot, 'package.json'), '{"private":true}')
    await writeFile(path.join(packageBRoot, 'package.json'), '{"private":true}')
    await writeFile(path.join(packageARoot, 'src/app.css'), '@import "tailwindcss";')
    await writeFile(
      path.join(packageBRoot, 'src/app.css'),
      '@import "tailwindcss";\n@import "../../a/src/shared.css";',
    )

    const manager = new TailwindProjectManager()
    requireProject(
      await manager.getProject(path.join(packageARoot, 'src/component.tsx'), workspaceRoot),
    )

    const warn = console.warn
    console.warn = () => {}
    try {
      await expect(
        manager.getProject(path.join(packageBRoot, 'src/component.tsx'), workspaceRoot),
      ).resolves.toBeNull()
    } finally {
      console.warn = warn
    }

    const sharedStylesheet = path.join(packageARoot, 'src/shared.css')
    await writeFile(sharedStylesheet, '@utility cross-package-shared { display: inline-grid; }')
    manager.invalidatePath(sharedStylesheet)

    const project = requireProject(
      await manager.getProject(path.join(packageBRoot, 'src/component.tsx'), workspaceRoot),
    )
    expect(project.validator.getValidCandidates(['cross-package-shared'])).toEqual(
      new Set(['cross-package-shared']),
    )
  })

  it('returns null when a Tailwind v4 design system cannot load', async () => {
    const warn = console.warn
    console.warn = () => {}

    try {
      const manager = new TailwindProjectManager()
      const project = await manager.getProject(path.join(brokenFixtureRoot, 'src/component.js'))

      expect(project).toBeNull()
    } finally {
      console.warn = warn
    }
  })

  it('returns null for Tailwind v3 projects', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'tailwind-class-highlighting-v3-'))
    temporaryDirectories.push(directory)
    const tailwindDirectory = path.join(directory, 'node_modules/tailwindcss')
    await mkdir(tailwindDirectory, { recursive: true })
    await writeFile(path.join(directory, 'package.json'), '{"private":true}')
    await writeFile(
      path.join(tailwindDirectory, 'package.json'),
      '{"name":"tailwindcss","version":"3.4.17","main":"index.js"}',
    )
    await writeFile(path.join(tailwindDirectory, 'index.js'), 'module.exports = {}')
    const documentPath = path.join(directory, 'component.js')
    await writeFile(documentPath, 'export const className = "flex"')

    const manager = new TailwindProjectManager()
    await expect(manager.getProject(documentPath)).resolves.toBeNull()
  })

  it('does not resolve Tailwind from outside the document workspace root', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'tailwind-class-highlighting-boundary-'))
    temporaryDirectories.push(directory)
    const workspaceRoot = path.join(directory, 'workspace')
    const sourceDirectory = path.join(workspaceRoot, 'src')
    const tailwindDirectory = path.join(directory, 'node_modules/tailwindcss')
    await mkdir(sourceDirectory, { recursive: true })
    await mkdir(tailwindDirectory, { recursive: true })
    await writeFile(path.join(directory, 'package.json'), '{"private":true}')
    await writeFile(path.join(directory, 'app.css'), '@import "tailwindcss";')
    await writeFile(
      path.join(tailwindDirectory, 'package.json'),
      '{"name":"tailwindcss","version":"4.0.0","main":"index.js"}',
    )
    await writeFile(
      path.join(tailwindDirectory, 'index.js'),
      'module.exports.__unstable__loadDesignSystem = async () => ({ candidatesToCss: (classes) => classes.map(() => ".x{}"), getVariants: () => [] })',
    )
    const documentPath = path.join(sourceDirectory, 'component.js')
    await writeFile(documentPath, 'export const className = "flex"')

    const manager = new TailwindProjectManager()
    await expect(manager.getProject(documentPath, workspaceRoot)).resolves.toBeNull()
    await expect(manager.getProject(documentPath)).resolves.not.toBeNull()
  })

  it('loads the README screenshot example through the real Tailwind v4 project', async () => {
    const manager = new TailwindProjectManager()
    const workspaceRoot = path.resolve('.')
    const documentPath = path.resolve('examples/highlighting-preview.tsx')
    const project = await manager.getProject(documentPath, workspaceRoot)

    expect(project?.entrypoint).toBe(path.resolve('examples/highlighting-preview.css'))
    expect(
      project?.validator.getValidCandidates([
        'card-glow',
        'w-[720px]',
        'md:flex-row',
        'tablet:gap-8',
        '@card:flex-row',
        'hover:border-sky-400/70',
        'hocus:bg-brand/10',
        '[&_svg]:size-5',
        '!ring-1',
      ]),
    ).toEqual(
      new Set([
        'card-glow',
        'w-[720px]',
        'md:flex-row',
        'tablet:gap-8',
        '@card:flex-row',
        'hover:border-sky-400/70',
        'hocus:bg-brand/10',
        '[&_svg]:size-5',
        '!ring-1',
      ]),
    )
  })

  it('returns null when no Tailwind installation can be resolved', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'tailwind-class-highlighting-'))
    temporaryDirectories.push(directory)
    await writeFile(path.join(directory, 'package.json'), '{"private":true}')
    const documentPath = path.join(directory, 'component.tsx')
    await writeFile(documentPath, 'export const Component = () => null')

    const manager = new TailwindProjectManager()
    await expect(manager.getProject(documentPath)).resolves.toBeNull()
  })
})
