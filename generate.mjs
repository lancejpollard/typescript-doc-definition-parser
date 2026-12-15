import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import {
  emitBarrelFile,
  emitSymbolFile,
  extractDocLine,
  getEntityNameText,
  getPropertyName,
  mapHeadName,
  mapParameters,
  mapReturnType,
  mapTypeNode,
  toKebab,
} from './emit-term.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const localRequire = createRequire(import.meta.url)

function parseArguments(argv) {
  const result = {
    sources: path.join(SCRIPT_DIR, 'sources'),
    out: path.join(SCRIPT_DIR, 'out'),
    typescript: null,
    staleManifest: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if ((token === '--out' || token === '--output') && i + 1 < argv.length) {
      result.out = path.resolve(argv[i + 1])
      i += 1
    } else if (token === '--sources' && i + 1 < argv.length) {
      result.sources = path.resolve(argv[i + 1])
      i += 1
    } else if (token === '--typescript' && i + 1 < argv.length) {
      result.typescript = path.resolve(argv[i + 1])
      i += 1
    } else if (token === '--stale-manifest' && i + 1 < argv.length) {
      result.staleManifest = path.resolve(argv[i + 1])
      i += 1
    }
  }
  return result
}

async function loadTypeScript(cliPath) {
  const explicit = cliPath ?? process.env.TYPESCRIPT_PATH ?? null
  if (explicit) {
    const resolved = path.resolve(explicit)
    const entry = fs.statSync(resolved).isDirectory()
      ? path.join(resolved, 'lib', 'typescript.js')
      : resolved
    return localRequire(entry)
  }
  try {
    return localRequire('typescript')
  } catch {
    const mod = await import('typescript')
    return mod.default ?? mod
  }
}

function walkFiles(dir, base = '') {
  const files = []
  if (!fs.existsSync(dir)) return files
  for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, dirent.name)
    const rel = base ? `${base}/${dirent.name}` : dirent.name
    if (dirent.isDirectory()) {
      files.push(...walkFiles(full, rel))
    } else if (dirent.isFile()) {
      files.push({ full, rel })
    }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel))
  return files
}

function classifyTypescriptLib(filename) {
  if (filename === 'lib.d.ts' || filename === 'lib.es6.d.ts') return null
  if (filename === 'lib.dom.d.ts') return { category: 'browser', moduleName: 'dom' }
  if (filename === 'lib.dom.iterable.d.ts' || filename === 'lib.dom.asynciterable.d.ts') {
    return { category: 'browser', moduleName: 'dom-iterable' }
  }
  if (filename.startsWith('lib.webworker')) {
    return { category: 'browser', moduleName: 'webworker' }
  }
  if (filename === 'lib.scripthost.d.ts') {
    return { category: 'browser', moduleName: 'scripthost' }
  }
  if (filename.startsWith('lib.decorators')) {
    return { category: 'javascript', moduleName: 'decorators' }
  }
  if (filename === 'lib.es5.d.ts') {
    return { category: 'javascript', moduleName: 'es5' }
  }
  const esMatch = filename.match(/^lib\.(es\d{4})(?:\.[^.]+)*\.d\.ts$/)
  if (esMatch) {
    return { category: 'javascript', moduleName: esMatch[1] }
  }
  if (filename.startsWith('lib.esnext')) {
    return { category: 'javascript', moduleName: 'esnext' }
  }
  return null
}

function classifyNodeFile(relPath) {
  if (!relPath.endsWith('.d.ts')) return null
  if (
    relPath === 'index.d.ts' ||
    relPath.startsWith('ts5.') ||
    relPath.startsWith('compatibility/') ||
    relPath.includes('/compatibility/')
  ) {
    return null
  }
  if (relPath.startsWith('web-globals/')) {
    return { category: 'node', moduleName: 'web-globals', hostModule: 'global:globalThis' }
  }
  if (relPath === 'buffer.buffer.d.ts') {
    return { category: 'node', moduleName: 'buffer', hostModule: 'node:buffer' }
  }
  if (relPath === 'inspector.generated.d.ts') {
    return { category: 'node', moduleName: 'inspector', hostModule: 'node:inspector' }
  }
  if (relPath === 'globals.typedarray.d.ts' || relPath === 'globals.d.ts' || relPath === 'globals.global.d.ts') {
    return { category: 'node', moduleName: 'globals', hostModule: 'global:globalThis' }
  }
  const withoutExt = relPath.replace(/\.d\.ts$/, '')
  const segments = withoutExt.split('/').map(toKebab).filter(Boolean)
  const moduleName = segments.join('-')
  if (!moduleName) return null
  return { category: 'node', moduleName, hostModule: `node:${withoutExt}` }
}

function createModuleStore() {
  return {
    forms: new Map(),
    tasks: new Map(),
    hosts: new Map(),
    companionStatics: new Map(),
  }
}

function getOrCreateForm(store, kebab, hostName, doc) {
  let record = store.forms.get(kebab)
  if (!record) {
    record = {
      kind: 'form',
      kebab,
      hostName,
      doc: doc ?? null,
      heads: [],
      headSet: new Set(),
      bases: [],
      baseSet: new Set(),
      links: [],
      linkMap: new Map(),
      tasks: [],
      cases: [],
      caseSet: new Set(),
      aliasType: null,
      isStructural: false,
    }
    store.forms.set(kebab, record)
  } else if (!record.doc && doc) {
    record.doc = doc
  }
  return record
}

function addHeads(record, typeParameters) {
  const paramMap = new Map()
  for (const existing of record.heads) {
    paramMap.set(existing, existing)
  }
  for (const tp of typeParameters ?? []) {
    const raw = tp.name.text
    const mapped = mapHeadName(raw)
    paramMap.set(raw, mapped)
    if (!record.headSet.has(mapped)) {
      record.headSet.add(mapped)
      record.heads.push(mapped)
    }
  }
  return paramMap
}

function buildTaskHeads(typeParameters, parentTypeParams) {
  const heads = []
  const seen = new Set()
  const merged = new Map(parentTypeParams ?? [])
  for (const tp of typeParameters ?? []) {
    const raw = tp.name.text
    const mapped = mapHeadName(raw)
    merged.set(raw, mapped)
    if (!seen.has(mapped)) {
      seen.add(mapped)
      heads.push(mapped)
    }
  }
  return { heads, typeParams: merged }
}

function hasPrivateOrProtectedModifier(node, tsApi) {
  const mods = tsApi.canHaveModifiers && tsApi.canHaveModifiers(node)
    ? tsApi.getModifiers(node)
    : node.modifiers
  if (!mods) return false
  return mods.some(
    m =>
      m.kind === tsApi.SyntaxKind.PrivateKeyword ||
      m.kind === tsApi.SyntaxKind.ProtectedKeyword,
  )
}

function addMemberToForm(record, member, context, sourceFile, tsApi) {
  if (hasPrivateOrProtectedModifier(member, tsApi)) return

  if (
    tsApi.isPropertySignature(member) ||
    tsApi.isPropertyDeclaration(member)
  ) {
    const rawProp = getPropertyName(member.name, tsApi)
    if (!rawProp || rawProp === 'prototype') return
    const kebab = toKebab(rawProp)
    const optional = Boolean(member.questionToken)
    const type = mapTypeNode(member.type, context, tsApi)
    const doc = extractDocLine(member, sourceFile, tsApi)

    if (!record.linkMap.has(kebab)) {
      const link = { kebab, hostName: rawProp, type, optional, doc }
      record.linkMap.set(kebab, link)
      record.links.push(link)
    } else {
      const existing = record.linkMap.get(kebab)
      if (!existing.doc && doc) existing.doc = doc
      if (existing.type.kind === 'simple' && existing.type.name === 'dynamic' && type.name !== 'dynamic') {
        existing.type = type
      }
    }
    return
  }

  if (tsApi.isGetAccessorDeclaration(member)) {
    const rawProp = getPropertyName(member.name, tsApi)
    if (!rawProp || rawProp === 'prototype') return
    const kebab = toKebab(rawProp)
    const type = mapTypeNode(member.type, context, tsApi)
    const doc = extractDocLine(member, sourceFile, tsApi)
    if (!record.linkMap.has(kebab)) {
      const link = { kebab, hostName: rawProp, type, optional: false, doc }
      record.linkMap.set(kebab, link)
      record.links.push(link)
    }
    return
  }

  if (
    tsApi.isMethodSignature(member) ||
    tsApi.isMethodDeclaration(member)
  ) {
    const rawMethod = getPropertyName(member.name, tsApi)
    if (!rawMethod) return
    const kebab = toKebab(rawMethod)
    const doc = extractDocLine(member, sourceFile, tsApi)
    const { heads, typeParams } = buildTaskHeads(
      member.typeParameters,
      context.typeParams,
    )
    const methodCtx = { ...context, typeParams }
    const params = mapParameters(member.parameters ?? [], methodCtx, tsApi)
    const { returnType, isAsync } = mapReturnType(member.type, methodCtx, tsApi)
    record.tasks.push({
      kebab,
      hostName: rawMethod,
      doc,
      heads,
      params,
      returnType,
      isAsync,
    })
  }
}

function addHeritageToForm(record, heritageClauses, tsApi) {
  for (const clause of heritageClauses ?? []) {
    for (const expr of clause.types ?? []) {
      const raw = expr.expression.getText
        ? getEntityNameText(expr.expression) || expr.expression.getText()
        : getEntityNameText(expr.expression)
      if (!raw || /[^A-Za-z0-9_.$]/.test(raw)) continue
      const parts = raw.split('.').filter(Boolean)
      const shortRaw = parts[parts.length - 1] ?? raw
      const qualifiedKebab = parts.map(toKebab).join('-')
      const shortKebab = toKebab(shortRaw)
      if (!record.baseSet.has(qualifiedKebab)) {
        record.baseSet.add(qualifiedKebab)
        record.bases.push({ rawName: raw, qualifiedKebab, shortKebab })
      }
    }
  }
}

function extractStringUnionCases(typeNode, tsApi) {
  const SK = tsApi.SyntaxKind
  if (typeNode.kind !== SK.UnionType) return null
  const literals = []
  for (const branch of typeNode.types ?? []) {
    if (branch.kind === SK.UndefinedKeyword || branch.kind === SK.NullKeyword) {
      continue
    }
    if (
      branch.kind === SK.LiteralType &&
      branch.literal &&
      (tsApi.isStringLiteral(branch.literal) ||
        tsApi.isNoSubstitutionTemplateLiteral(branch.literal))
    ) {
      literals.push(branch.literal.text)
      continue
    }
    return null
  }
  const nonEmpty = literals.filter(s => s.length > 0)
  if (nonEmpty.length === 0) return null
  return nonEmpty
}

function qualifyName(nsPrefix, rawName) {
  const hostName = nsPrefix ? `${nsPrefix}.${rawName}` : rawName
  const kebab = nsPrefix
    ? `${nsPrefix.split('.').map(toKebab).join('-')}-${toKebab(rawName)}`
    : toKebab(rawName)
  return { hostName, kebab }
}

function collectStatements(statements, store, moduleName, nsPrefix, sourceFile, tsApi) {
  for (const stmt of statements) {
    if (tsApi.isInterfaceDeclaration(stmt)) {
      const { hostName, kebab } = qualifyName(nsPrefix, stmt.name.text)
      const doc = extractDocLine(stmt, sourceFile, tsApi)
      const record = getOrCreateForm(store, kebab, hostName, doc)
      record.isStructural = true
      const typeParams = addHeads(record, stmt.typeParameters)
      addHeritageToForm(record, stmt.heritageClauses, tsApi)
      const ctx = { enclosingForm: kebab, typeParams }
      for (const member of stmt.members ?? []) {
        addMemberToForm(record, member, ctx, sourceFile, tsApi)
      }
      continue
    }

    if (tsApi.isClassDeclaration(stmt) && stmt.name) {
      const { hostName, kebab } = qualifyName(nsPrefix, stmt.name.text)
      const doc = extractDocLine(stmt, sourceFile, tsApi)
      const record = getOrCreateForm(store, kebab, hostName, doc)
      record.isStructural = true
      const typeParams = addHeads(record, stmt.typeParameters)
      addHeritageToForm(record, stmt.heritageClauses, tsApi)
      const ctx = { enclosingForm: kebab, typeParams }
      for (const member of stmt.members ?? []) {
        addMemberToForm(record, member, ctx, sourceFile, tsApi)
      }
      continue
    }

    if (tsApi.isEnumDeclaration(stmt)) {
      const { hostName, kebab } = qualifyName(nsPrefix, stmt.name.text)
      const doc = extractDocLine(stmt, sourceFile, tsApi)
      const record = getOrCreateForm(store, kebab, hostName, doc)
      record.isStructural = true
      for (const member of stmt.members ?? []) {
        const rawMem = getPropertyName(member.name, tsApi)
        if (!rawMem) continue
        const memKebab = toKebab(rawMem)
        if (record.caseSet.has(memKebab)) continue
        record.caseSet.add(memKebab)
        const entry = { kebab: memKebab }
        if (member.initializer) {
          if (tsApi.isStringLiteral(member.initializer)) {
            entry.textValue = member.initializer.text
          } else if (tsApi.isNumericLiteral(member.initializer)) {
            entry.numValue = member.initializer.text
          }
        }
        record.cases.push(entry)
      }
      continue
    }

    if (tsApi.isTypeAliasDeclaration(stmt)) {
      const { hostName, kebab } = qualifyName(nsPrefix, stmt.name.text)
      const doc = extractDocLine(stmt, sourceFile, tsApi)
      const existing = store.forms.get(kebab)
      if (existing && existing.isStructural) {
        if (!existing.doc && doc) existing.doc = doc
        continue
      }
      const record = getOrCreateForm(store, kebab, hostName, doc)
      const typeParams = addHeads(record, stmt.typeParameters)
      const ctx = { enclosingForm: kebab, typeParams }

      const stringCases = extractStringUnionCases(stmt.type, tsApi)
      if (stringCases) {
        for (const textVal of stringCases) {
          const cKebab = toKebab(textVal)
          if (record.caseSet.has(cKebab)) continue
          record.caseSet.add(cKebab)
          record.cases.push({ kebab: cKebab, textValue: textVal })
        }
        continue
      }

      if (tsApi.isTypeLiteralNode(stmt.type) && (stmt.type.members?.length ?? 0) > 0) {
        let addedAny = false
        for (const member of stmt.type.members) {
          if (
            tsApi.isPropertySignature(member) ||
            tsApi.isMethodSignature(member) ||
            tsApi.isGetAccessorDeclaration(member)
          ) {
            addMemberToForm(record, member, ctx, sourceFile, tsApi)
            addedAny = true
          }
        }
        if (addedAny) continue
      }

      record.aliasType = mapTypeNode(stmt.type, ctx, tsApi)
      continue
    }

    if (tsApi.isFunctionDeclaration(stmt) && stmt.name) {
      const { hostName, kebab } = qualifyName(nsPrefix, stmt.name.text)
      const doc = extractDocLine(stmt, sourceFile, tsApi)
      const { heads, typeParams } = buildTaskHeads(stmt.typeParameters, null)
      const ctx = { enclosingForm: null, typeParams }
      const params = mapParameters(stmt.parameters ?? [], ctx, tsApi)
      const { returnType, isAsync } = mapReturnType(stmt.type, ctx, tsApi)

      let taskRecord = store.tasks.get(kebab)
      if (!taskRecord) {
        taskRecord = {
          kind: 'task',
          kebab,
          hostName,
          overloads: [],
        }
        store.tasks.set(kebab, taskRecord)
      }
      taskRecord.overloads.push({
        kebab,
        hostName,
        doc,
        heads,
        params,
        returnType,
        isAsync,
      })
      continue
    }

    if (tsApi.isVariableStatement(stmt)) {
      const stmtDoc = extractDocLine(stmt, sourceFile, tsApi)
      for (const decl of stmt.declarationList?.declarations ?? []) {
        if (!tsApi.isIdentifier(decl.name)) continue
        const rawName = decl.name.text
        const { hostName, kebab } = qualifyName(nsPrefix, rawName)
        const doc = extractDocLine(decl, sourceFile, tsApi) ?? stmtDoc

        // Check if this is a DOM/ES constructor object `{ prototype: Foo; new(...): Foo; ... }`.
        if (decl.type && tsApi.isTypeLiteralNode(decl.type)) {
          const hasPrototype = (decl.type.members ?? []).some(
            m =>
              tsApi.isPropertySignature(m) &&
              getPropertyName(m.name, tsApi) === 'prototype',
          )
          if (hasPrototype) {
            if (!store.companionStatics.has(kebab)) {
              store.companionStatics.set(kebab, [])
            }
            store.companionStatics.get(kebab).push({
              members: decl.type.members,
              sourceFile,
            })
            continue
          }
        }

        if (!store.hosts.has(kebab)) {
          const ctx = { enclosingForm: null, typeParams: new Map() }
          const type = mapTypeNode(decl.type, ctx, tsApi)
          store.hosts.set(kebab, {
            kind: 'host',
            kebab,
            hostName,
            doc,
            type,
          })
        }
      }
      continue
    }

    if (tsApi.isModuleDeclaration(stmt)) {
      if (!stmt.body) continue
      const isGlobal =
        (stmt.flags & tsApi.NodeFlags.GlobalAugmentation) !== 0 ||
        (tsApi.isIdentifier(stmt.name) && stmt.name.text === 'global')
      const isStringModule = tsApi.isStringLiteral(stmt.name)

      let nextPrefix = nsPrefix
      if (isGlobal || isStringModule) {
        nextPrefix = nsPrefix
      } else if (tsApi.isIdentifier(stmt.name)) {
        const nsName = stmt.name.text
        if (!nsPrefix && toKebab(nsName) === moduleName) {
          nextPrefix = ''
        } else {
          nextPrefix = nsPrefix ? `${nsPrefix}.${nsName}` : nsName
        }
      }

      // Handle dotted namespaces `namespace A.B { ... }`.
      let body = stmt.body
      while (tsApi.isModuleDeclaration(body)) {
        if (tsApi.isIdentifier(body.name)) {
          nextPrefix = nextPrefix ? `${nextPrefix}.${body.name.text}` : body.name.text
        }
        body = body.body
      }
      if (body && tsApi.isModuleBlock(body)) {
        collectStatements(
          body.statements,
          store,
          moduleName,
          nextPrefix,
          sourceFile,
          tsApi,
        )
      }
    }
  }
}

function finalizeModuleSymbols(store, tsApi) {
  // Attach companion static members (`declare var Foo: { prototype: Foo; ... }`) to matching forms.
  for (const [kebab, batches] of store.companionStatics.entries()) {
    const form = store.forms.get(kebab)
    if (!form) continue
    const ctx = {
      enclosingForm: kebab,
      typeParams: new Map(form.heads.map(h => [h, h])),
    }
    for (const batch of batches) {
      for (const member of batch.members) {
        addMemberToForm(form, member, ctx, batch.sourceFile, tsApi)
      }
    }
  }

  const finalMap = new Map()
  for (const [kebab, form] of store.forms.entries()) {
    finalMap.set(kebab, form)
  }
  for (const [kebab, task] of store.tasks.entries()) {
    if (!finalMap.has(kebab)) {
      finalMap.set(kebab, task)
    }
  }
  for (const [kebab, host] of store.hosts.entries()) {
    if (!finalMap.has(kebab)) {
      finalMap.set(kebab, host)
    }
  }
  return finalMap
}

function buildGlobalSymbolIndex(categories) {
  // Map from kebab -> array of entries { category, moduleName, kebab, kind, headCount, importPath }
  const byKebab = new Map()
  for (const [category, modules] of categories.entries()) {
    for (const [moduleName, symbols] of modules.entries()) {
      for (const [kebab, record] of symbols.entries()) {
        const entry = {
          category,
          moduleName,
          kebab,
          kind: record.kind,
          headCount: record.kind === 'form' ? record.heads.length : 0,
          importPath: `@term/platform/${category}/${moduleName}/${kebab}`,
        }
        if (!byKebab.has(kebab)) byKebab.set(kebab, [])
        byKebab.get(kebab).push(entry)
      }
    }
  }

  const MODULE_PRIORITY = {
    dom: 1,
    es5: 1,
    es2015: 2,
    es2016: 3,
    es2017: 4,
    es2018: 5,
    es2019: 6,
    es2020: 7,
    es2021: 8,
    es2022: 9,
    es2023: 10,
    es2024: 11,
    es2025: 12,
    esnext: 13,
    globals: 1,
    events: 2,
    buffer: 3,
    stream: 4,
    fs: 5,
    webworker: 2,
  }

  function rankEntry(entry, currentCategory, currentModule) {
    if (entry.category === currentCategory && entry.moduleName === currentModule) {
      return 0
    }
    if (entry.category === currentCategory) {
      return 100 + (MODULE_PRIORITY[entry.moduleName] ?? 50)
    }
    if (entry.category === 'javascript') {
      return 200 + (MODULE_PRIORITY[entry.moduleName] ?? 50)
    }
    if (entry.category === 'browser') {
      return 300 + (MODULE_PRIORITY[entry.moduleName] ?? 50)
    }
    return 400 + (MODULE_PRIORITY[entry.moduleName] ?? 50)
  }

  return function makeResolver(currentCategory, currentModule) {
    return function resolveImport(qualifiedKebab, shortKebab, options = {}) {
      const candidates =
        byKebab.get(qualifiedKebab) ??
        (shortKebab !== qualifiedKebab ? byKebab.get(shortKebab) : null) ??
        null
      if (!candidates || candidates.length === 0) return null

      const filtered = options.formsOnly
        ? candidates.filter(c => c.kind === 'form')
        : candidates.filter(c => c.kind === 'form')

      if (filtered.length === 0) return null

      let best = filtered[0]
      let bestScore = rankEntry(best, currentCategory, currentModule)
      for (let i = 1; i < filtered.length; i += 1) {
        const score = rankEntry(filtered[i], currentCategory, currentModule)
        if (score < bestScore) {
          best = filtered[i]
          bestScore = score
        }
      }
      return best
    }
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  const tsApi = await loadTypeScript(options.typescript)

  const tsDir = path.join(options.sources, 'typescript')
  const nodeDir = path.join(options.sources, 'node')

  if (!fs.existsSync(tsDir) && !fs.existsSync(nodeDir)) {
    throw new Error(
      `No source definitions found under ${options.sources}. Run "node fetch.mjs" first.`,
    )
  }

  // category -> Map<moduleName, store>
  const rawCategories = new Map([
    ['javascript', new Map()],
    ['browser', new Map()],
    ['node', new Map()],
  ])

  function getStore(category, moduleName) {
    const modMap = rawCategories.get(category)
    if (!modMap.has(moduleName)) {
      modMap.set(moduleName, createModuleStore())
    }
    return modMap.get(moduleName)
  }

  let parsedSourceFiles = 0

  for (const file of walkFiles(tsDir)) {
    const target = classifyTypescriptLib(file.rel)
    if (!target) continue
    const content = fs.readFileSync(file.full, 'utf8')
    const sourceFile = tsApi.createSourceFile(
      file.full,
      content,
      tsApi.ScriptTarget.Latest,
      true,
      tsApi.ScriptKind.TS,
    )
    const store = getStore(target.category, target.moduleName)
    collectStatements(
      sourceFile.statements,
      store,
      target.moduleName,
      '',
      sourceFile,
      tsApi,
    )
    parsedSourceFiles += 1
  }

  const moduleHostModules = new Map()

  for (const file of walkFiles(nodeDir)) {
    const target = classifyNodeFile(file.rel)
    if (!target) continue
    if (target.hostModule && !moduleHostModules.has(`${target.category}/${target.moduleName}`)) {
      moduleHostModules.set(`${target.category}/${target.moduleName}`, target.hostModule)
    }
    const content = fs.readFileSync(file.full, 'utf8')
    const sourceFile = tsApi.createSourceFile(
      file.full,
      content,
      tsApi.ScriptTarget.Latest,
      true,
      tsApi.ScriptKind.TS,
    )
    const store = getStore(target.category, target.moduleName)
    collectStatements(
      sourceFile.statements,
      store,
      target.moduleName,
      '',
      sourceFile,
      tsApi,
    )
    parsedSourceFiles += 1
  }

  // Finalize merged modules.
  const categories = new Map()
  for (const [category, modMap] of rawCategories.entries()) {
    const finalMods = new Map()
    for (const [moduleName, store] of modMap.entries()) {
      const symbols = finalizeModuleSymbols(store, tsApi)
      if (symbols.size > 0) {
        finalMods.set(moduleName, symbols)
      }
    }
    categories.set(category, finalMods)
  }

  const makeResolver = buildGlobalSymbolIndex(categories)
  const writtenFiles = new Set()
  const stats = {
    javascript: { modules: 0, symbols: 0, files: 0 },
    browser: { modules: 0, symbols: 0, files: 0 },
    node: { modules: 0, symbols: 0, files: 0 },
  }

  function writeTermFile(targetPath, content) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    fs.writeFileSync(targetPath, content, 'utf8')
    writtenFiles.add(path.resolve(targetPath))
  }

  for (const [category, modMap] of categories.entries()) {
    const sortedModules = [...modMap.keys()].sort()
    const categoryExports = []

    if (
      category === 'javascript' &&
      fs.existsSync(path.join(options.out, 'javascript', 'native.term'))
    ) {
      categoryExports.push('@term/platform/javascript/native')
    }

    for (const moduleName of sortedModules) {
      const symbols = modMap.get(moduleName)
      const resolver = makeResolver(category, moduleName)
      const sortedSymbols = [...symbols.keys()].sort()
      const moduleExports = []

      for (const kebab of sortedSymbols) {
        const record = symbols.get(kebab)
        let hostAnchor
        if (category === 'node') {
          const hostModule =
            moduleHostModules.get(`node/${moduleName}`) ?? `node:${moduleName}`
          const hostAlias =
            hostModule === 'global:globalThis'
              ? 'platform-global-this'
              : `platform-${toKebab(hostModule)}`
          hostAnchor = { module: hostModule, alias: hostAlias }
        } else if (
          record.kind === 'form' &&
          /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(record.hostName || '')
        ) {
          hostAnchor = {
            module: `global:${record.hostName}`,
            alias: `platform-global-${record.kebab}`,
          }
        } else {
          hostAnchor = {
            module: 'global:globalThis',
            alias: 'platform-global-this',
          }
        }
        const content = emitSymbolFile(record, resolver, hostAnchor)
        const filePath = path.join(options.out, category, moduleName, `${kebab}.term`)
        writeTermFile(filePath, content)
        moduleExports.push(`@term/platform/${category}/${moduleName}/${kebab}`)
        stats[category].symbols += 1
        stats[category].files += 1
      }

      const moduleBarrelPath = path.join(options.out, category, `${moduleName}.term`)
      writeTermFile(moduleBarrelPath, emitBarrelFile(moduleExports))
      stats[category].modules += 1
      stats[category].files += 1
      categoryExports.push(`@term/platform/${category}/${moduleName}`)
    }

    const categoryBarrelPath = path.join(options.out, `${category}.term`)
    writeTermFile(categoryBarrelPath, emitBarrelFile(categoryExports))
    stats[category].files += 1
  }

  // Record stale files (without deleting anything).
  const staleFiles = []
  const preservedManual = new Set([
    path.resolve(options.out, 'javascript', 'native.term'),
  ])

  for (const category of ['javascript', 'browser', 'node']) {
    const catDir = path.join(options.out, category)
    for (const existing of walkFiles(catDir)) {
      if (!existing.rel.endsWith('.term')) continue
      const abs = path.resolve(existing.full)
      if (!writtenFiles.has(abs) && !preservedManual.has(abs)) {
        staleFiles.push(abs)
      }
    }
  }
  staleFiles.sort()

  if (options.staleManifest) {
    fs.mkdirSync(path.dirname(options.staleManifest), { recursive: true })
    fs.writeFileSync(
      options.staleManifest,
      staleFiles.length > 0 ? `${staleFiles.join('\n')}\n` : '',
      'utf8',
    )
  }

  console.log(`[generate] Parsed ${parsedSourceFiles} TypeScript .d.ts files`)
  for (const category of ['javascript', 'browser', 'node']) {
    const s = stats[category]
    console.log(
      `[generate] ${category}: ${s.modules} modules, ${s.symbols} symbols, ${s.files} .term files written`,
    )
  }
  console.log(
    `[generate] Total .term files written: ${writtenFiles.size} | Stale files detected: ${staleFiles.length}`,
  )
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
