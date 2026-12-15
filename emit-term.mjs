const BUILTIN_TYPES = new Set([
  'text',
  'boolean',
  'float',
  'number',
  'void',
  'dynamic',
  'unknown',
  'list',
  'hash',
  'task',
])

const RESERVED_HEAD_NAMES = new Set([
  ...BUILTIN_TYPES,
  'maybe',
  'or',
  'and',
  'self',
  'this',
])

export function toKebab(rawName) {
  if (!rawName || typeof rawName !== 'string') return 'item'
  let value = rawName
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .toLowerCase()
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')

  if (!value) return 'item'
  if (/^[0-9]/.test(value)) {
    value = `n-${value}`
  }
  return value
}

export function escapeTermText(value) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
}

export function extractDocLine(node, sourceFile, tsApi) {
  const fullText = sourceFile.text
  const ranges = tsApi.getLeadingCommentRanges(fullText, node.pos)
  if (!ranges || ranges.length === 0) return null

  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const range = ranges[i]
    const raw = fullText.slice(range.pos, range.end)
    if (!raw.startsWith('/**')) continue
    const stripped = raw
      .replace(/^\/\*\*/, '')
      .replace(/\*\/$/, '')
      .split(/\r?\n/)
      .map(line => line.replace(/^\s*\*\s?/, '').trim())

    const collected = []
    for (const line of stripped) {
      if (!line) {
        if (collected.length > 0) break
        continue
      }
      if (line.startsWith('@') || line.startsWith('```')) {
        break
      }
      collected.push(line)
      if (collected.join(' ').length >= 120) break
    }

    if (collected.length === 0) continue
    let cleaned = collected
      .join(' ')
      .replace(/\{@link\s+([^}]+)\}/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()

    if (!cleaned || cleaned === 'MDN Reference') continue
    if (cleaned.length > 140) {
      const cut = cleaned.lastIndexOf(' ', 137)
      cleaned = `${cleaned.slice(0, cut > 60 ? cut : 137).trim()}...`
    }
    return cleaned
  }
  return null
}

export function getEntityNameText(entityName) {
  if (!entityName) return ''
  if (entityName.escapedText !== undefined) {
    return String(entityName.escapedText)
  }
  if (entityName.text !== undefined) {
    return String(entityName.text)
  }
  if (entityName.left && entityName.right) {
    return `${getEntityNameText(entityName.left)}.${getEntityNameText(entityName.right)}`
  }
  return ''
}

export function getPropertyName(nameNode, tsApi) {
  if (!nameNode) return null
  if (tsApi.isIdentifier(nameNode)) return nameNode.text
  if (tsApi.isStringLiteral(nameNode) || tsApi.isNumericLiteral(nameNode)) {
    return nameNode.text
  }
  if (tsApi.isPrivateIdentifier && tsApi.isPrivateIdentifier(nameNode)) {
    return null
  }
  return null
}

export function mapHeadName(rawName) {
  const kebab = toKebab(rawName)
  if (RESERVED_HEAD_NAMES.has(kebab)) {
    return `${kebab}-type`
  }
  return kebab
}

function makeSimple(name) {
  return { kind: 'simple', name }
}

function makeGeneric(name, args) {
  return { kind: 'generic', name, args }
}

function makeRef(rawName, args = []) {
  const parts = rawName.split('.').filter(Boolean)
  const shortRaw = parts[parts.length - 1] ?? rawName
  const qualifiedKebab = parts.map(toKebab).join('-')
  const shortKebab = toKebab(shortRaw)
  return {
    kind: 'ref',
    rawName,
    qualifiedKebab,
    shortKebab,
    args,
  }
}

function typeIrKey(ir) {
  if (!ir) return 'dynamic'
  if (ir.kind === 'simple') return `s:${ir.name}`
  if (ir.kind === 'ref') {
    const args = ir.args.map(typeIrKey).join(',')
    return `r:${ir.qualifiedKebab}(${args})`
  }
  if (ir.kind === 'generic') {
    const args = ir.args.map(typeIrKey).join(',')
    return `g:${ir.name}(${args})`
  }
  if (ir.kind === 'task') {
    const params = ir.params
      .map(p => `${p.name}:${typeIrKey(p.type)}:${p.optional ? '?' : ''}:${p.rest ? '*' : ''}`)
      .join(',')
    return `t:(${params})->${ir.isAsync ? 'async:' : ''}${typeIrKey(ir.returnType)}`
  }
  return 'dynamic'
}

export function mapTypeNode(typeNode, context, tsApi, options = {}) {
  if (!typeNode) return makeSimple('dynamic')
  const SK = tsApi.SyntaxKind

  switch (typeNode.kind) {
    case SK.StringKeyword:
      return makeSimple('text')
    case SK.BooleanKeyword:
      return makeSimple('boolean')
    case SK.NumberKeyword:
      return makeSimple('float')
    case SK.BigIntKeyword:
      return makeSimple('number')
    case SK.VoidKeyword:
    case SK.UndefinedKeyword:
    case SK.NullKeyword:
    case SK.NeverKeyword:
      return makeSimple('void')
    case SK.AnyKeyword:
      return makeSimple('dynamic')
    case SK.UnknownKeyword:
    case SK.ObjectKeyword:
      return makeSimple('unknown')
    case SK.SymbolKeyword:
      return makeRef('Symbol', [])
    case SK.ThisType:
      return context.enclosingForm
        ? makeSimple(context.enclosingForm)
        : makeSimple('dynamic')
    case SK.TemplateLiteralType:
      return makeSimple('text')
    case SK.TypePredicate:
      return makeSimple('boolean')
    case SK.LiteralType: {
      const lit = typeNode.literal
      if (!lit) return makeSimple('dynamic')
      if (lit.kind === SK.NullKeyword) return makeSimple('void')
      if (lit.kind === SK.TrueKeyword || lit.kind === SK.FalseKeyword) {
        return makeSimple('boolean')
      }
      if (tsApi.isStringLiteral(lit) || tsApi.isNoSubstitutionTemplateLiteral(lit)) {
        return makeSimple('text')
      }
      if (tsApi.isNumericLiteral(lit) || lit.kind === SK.PrefixUnaryExpression) {
        return makeSimple('float')
      }
      if (tsApi.isBigIntLiteral(lit)) {
        return makeSimple('number')
      }
      return makeSimple('dynamic')
    }
    case SK.ParenthesizedType:
      return mapTypeNode(typeNode.type, context, tsApi, options)
    case SK.OptionalType: {
      const inner = mapTypeNode(typeNode.type, context, tsApi)
      if (inner.kind === 'simple' && (inner.name === 'void' || inner.name === 'dynamic')) {
        return inner
      }
      if (inner.kind === 'generic' && inner.name === 'maybe') {
        return inner
      }
      return makeGeneric('maybe', [inner])
    }
    case SK.RestType:
      return mapTypeNode(typeNode.type, context, tsApi)
    case SK.ArrayType: {
      const elem = mapTypeNode(typeNode.elementType, context, tsApi)
      return makeGeneric('list', [elem])
    }
    case SK.TupleType: {
      const elements = (typeNode.elements ?? []).map(el => {
        const inner = tsApi.isNamedTupleMember(el) ? el.type : el
        return mapTypeNode(inner, context, tsApi)
      })
      const unique = []
      const seen = new Set()
      for (const el of elements) {
        const k = typeIrKey(el)
        if (!seen.has(k)) {
          seen.add(k)
          unique.push(el)
        }
      }
      if (unique.length === 1) {
        return makeGeneric('list', [unique[0]])
      }
      return makeGeneric('list', [makeSimple('dynamic')])
    }
    case SK.TypeOperator: {
      if (typeNode.operator === SK.ReadonlyKeyword) {
        return mapTypeNode(typeNode.type, context, tsApi, options)
      }
      if (typeNode.operator === SK.KeyOfKeyword) {
        return makeSimple('text')
      }
      if (typeNode.operator === SK.UniqueKeyword) {
        return makeRef('Symbol', [])
      }
      return makeSimple('dynamic')
    }
    case SK.UnionType: {
      let isNullable = false
      const nonNull = []
      const seen = new Set()

      for (const member of typeNode.types ?? []) {
        if (
          member.kind === SK.NullKeyword ||
          member.kind === SK.UndefinedKeyword ||
          member.kind === SK.VoidKeyword ||
          (member.kind === SK.LiteralType && member.literal?.kind === SK.NullKeyword)
        ) {
          isNullable = true
          continue
        }
        const mapped = mapTypeNode(member, context, tsApi)
        if (mapped.kind === 'simple' && mapped.name === 'void') {
          isNullable = true
          continue
        }
        if (mapped.kind === 'generic' && mapped.name === 'or') {
          for (const sub of mapped.args) {
            const k = typeIrKey(sub)
            if (!seen.has(k)) {
              seen.add(k)
              nonNull.push(sub)
            }
          }
          continue
        }
        if (mapped.kind === 'generic' && mapped.name === 'maybe') {
          isNullable = true
          const inner = mapped.args[0]
          const k = typeIrKey(inner)
          if (!seen.has(k)) {
            seen.add(k)
            nonNull.push(inner)
          }
          continue
        }
        const k = typeIrKey(mapped)
        if (!seen.has(k)) {
          seen.add(k)
          nonNull.push(mapped)
        }
      }

      if (nonNull.length === 0) return makeSimple('void')
      let core
      if (nonNull.length === 1) {
        core = nonNull[0]
      } else {
        core = makeGeneric('or', nonNull)
      }

      if (isNullable) {
        if (core.kind === 'simple' && (core.name === 'dynamic' || core.name === 'void')) {
          return core
        }
        if (core.kind === 'generic' && core.name === 'maybe') {
          return core
        }
        return makeGeneric('maybe', [core])
      }
      return core
    }
    case SK.IntersectionType: {
      const parts = []
      const seen = new Set()
      for (const member of typeNode.types ?? []) {
        const mapped = mapTypeNode(member, context, tsApi)
        if (mapped.kind === 'simple' && mapped.name === 'void') continue
        const k = typeIrKey(mapped)
        if (!seen.has(k)) {
          seen.add(k)
          parts.push(mapped)
        }
      }
      if (parts.length === 0) return makeSimple('dynamic')
      if (parts.length === 1) return parts[0]
      return makeGeneric('and', parts)
    }
    case SK.TypeReference: {
      const rawName = getEntityNameText(typeNode.typeName)
      const typeArgs = typeNode.typeArguments ?? []

      if (context.typeParams && context.typeParams.has(rawName)) {
        return makeSimple(context.typeParams.get(rawName))
      }

      if (rawName === 'Array' || rawName === 'ReadonlyArray' || rawName === 'ConcatArray') {
        const elem = typeArgs[0]
          ? mapTypeNode(typeArgs[0], context, tsApi)
          : makeSimple('dynamic')
        return makeGeneric('list', [elem])
      }

      if (
        rawName === 'Record' ||
        rawName === 'Map' ||
        rawName === 'ReadonlyMap' ||
        rawName === 'WeakMap'
      ) {
        const keyType = typeArgs[0]
          ? mapTypeNode(typeArgs[0], context, tsApi)
          : makeSimple('text')
        const valType = typeArgs[1]
          ? mapTypeNode(typeArgs[1], context, tsApi)
          : makeSimple('dynamic')
        return makeGeneric('hash', [keyType, valType])
      }

      if (
        rawName === 'Readonly' ||
        rawName === 'Required' ||
        rawName === 'Partial' ||
        rawName === 'NonNullable' ||
        rawName === 'Awaited' ||
        rawName === 'NoInfer' ||
        rawName === 'Omit' ||
        rawName === 'Pick'
      ) {
        return typeArgs[0]
          ? mapTypeNode(typeArgs[0], context, tsApi, options)
          : makeSimple('dynamic')
      }

      if (
        rawName === 'Extract' ||
        rawName === 'Exclude' ||
        rawName === 'ReturnType' ||
        rawName === 'Parameters' ||
        rawName === 'ConstructorParameters' ||
        rawName === 'InstanceType' ||
        rawName === 'ThisParameterType' ||
        rawName === 'OmitThisParameter' ||
        rawName === 'ThisType' ||
        rawName === 'Uppercase' ||
        rawName === 'Lowercase' ||
        rawName === 'Capitalize' ||
        rawName === 'Uncapitalize'
      ) {
        return makeSimple('dynamic')
      }

      if (rawName === 'Function') {
        return makeSimple('task')
      }

      if (rawName === 'Object') {
        return makeSimple('unknown')
      }

      const mappedArgs = typeArgs.map(arg => mapTypeNode(arg, context, tsApi))
      return makeRef(rawName, mappedArgs)
    }
    case SK.FunctionType:
    case SK.ConstructorType: {
      const fnParams = mapParameters(typeNode.parameters ?? [], context, tsApi)
      const { returnType, isAsync } = mapReturnType(typeNode.type, context, tsApi)
      return {
        kind: 'task',
        params: fnParams,
        returnType,
        isAsync,
      }
    }
    case SK.TypeLiteral: {
      const members = typeNode.members ?? []
      if (members.length === 1 && tsApi.isIndexSignatureDeclaration(members[0])) {
        const idx = members[0]
        const keyParam = idx.parameters?.[0]
        const keyType = keyParam?.type
          ? mapTypeNode(keyParam.type, context, tsApi)
          : makeSimple('text')
        const valType = idx.type
          ? mapTypeNode(idx.type, context, tsApi)
          : makeSimple('dynamic')
        return makeGeneric('hash', [keyType, valType])
      }
      return makeSimple('dynamic')
    }
    case SK.ImportType: {
      if (typeNode.qualifier) {
        const rawName = getEntityNameText(typeNode.qualifier)
        const mappedArgs = (typeNode.typeArguments ?? []).map(arg =>
          mapTypeNode(arg, context, tsApi),
        )
        return makeRef(rawName, mappedArgs)
      }
      return makeSimple('dynamic')
    }
    default:
      return makeSimple('dynamic')
  }
}

export function mapReturnType(typeNode, context, tsApi) {
  if (!typeNode) {
    return { returnType: makeSimple('void'), isAsync: false }
  }
  const SK = tsApi.SyntaxKind
  if (typeNode.kind === SK.ParenthesizedType) {
    return mapReturnType(typeNode.type, context, tsApi)
  }
  if (typeNode.kind === SK.TypeReference) {
    const rawName = getEntityNameText(typeNode.typeName)
    if (rawName === 'Promise' || rawName === 'PromiseLike') {
      const innerArg = typeNode.typeArguments?.[0]
      const inner = innerArg
        ? mapTypeNode(innerArg, context, tsApi)
        : makeSimple('void')
      return { returnType: inner, isAsync: true }
    }
  }
  return {
    returnType: mapTypeNode(typeNode, context, tsApi),
    isAsync: false,
  }
}

export function mapParameters(paramNodes, context, tsApi) {
  const result = []
  const usedNames = new Set()

  for (let i = 0; i < paramNodes.length; i += 1) {
    const param = paramNodes[i]
    const rawName = tsApi.isIdentifier(param.name)
      ? param.name.text
      : `arg${i + 1}`

    // TypeScript `this: T` fake parameter is not a runtime argument.
    if (rawName === 'this') continue

    let kebab = toKebab(rawName)
    if (usedNames.has(kebab)) {
      let suffix = 2
      while (usedNames.has(`${kebab}-${suffix}`)) suffix += 1
      kebab = `${kebab}-${suffix}`
    }
    usedNames.add(kebab)

    const isRest = Boolean(param.dotDotDotToken)
    const isOptional = !isRest && Boolean(param.questionToken || param.initializer)
    let type = mapTypeNode(param.type, context, tsApi)
    if (isRest && !(type.kind === 'generic' && type.name === 'list')) {
      type = makeGeneric('list', [type])
    }

    result.push({
      name: kebab,
      type,
      optional: isOptional,
      rest: isRest,
    })
  }
  return result
}

function resolveTypeIr(ir, scopeHeads, selfKebab, resolveImport, imports, allowSelfRef = true) {
  if (!ir) return makeSimple('dynamic')

  if (ir.kind === 'simple') {
    if (ir.name === 'maybe') {
      imports.set('maybe', '@term/platform/shared/maybe')
    } else if (ir.name === 'or') {
      imports.set('or', '@term/platform/shared/or')
    } else if (ir.name === 'and') {
      imports.set('and', '@term/platform/shared/and')
    }
    return ir
  }

  if (ir.kind === 'generic') {
    if (ir.name === 'maybe') {
      imports.set('maybe', '@term/platform/shared/maybe')
    } else if (ir.name === 'or') {
      imports.set('or', '@term/platform/shared/or')
    } else if (ir.name === 'and') {
      imports.set('and', '@term/platform/shared/and')
    }
    const resolvedArgs = ir.args.map(arg =>
      resolveTypeIr(arg, scopeHeads, selfKebab, resolveImport, imports, allowSelfRef),
    )

    // Re-deduplicate `or` / `and` after unresolved refs collapse to `dynamic`.
    if (ir.name === 'or' || ir.name === 'and') {
      const unique = []
      const seen = new Set()
      for (const a of resolvedArgs) {
        const k = typeIrKey(a)
        if (!seen.has(k)) {
          seen.add(k)
          unique.push(a)
        }
      }
      if (unique.length === 0) return makeSimple('dynamic')
      if (unique.length === 1) return unique[0]
      return makeGeneric(ir.name, unique)
    }

    if (ir.name === 'maybe') {
      const inner = resolvedArgs[0] ?? makeSimple('dynamic')
      if (inner.kind === 'simple' && (inner.name === 'dynamic' || inner.name === 'void')) {
        return inner
      }
      if (inner.kind === 'generic' && inner.name === 'maybe') {
        return inner
      }
      return makeGeneric('maybe', [inner])
    }

    return makeGeneric(ir.name, resolvedArgs)
  }

  if (ir.kind === 'task') {
    const resolvedParams = ir.params.map(p => ({
      ...p,
      type: resolveTypeIr(p.type, scopeHeads, selfKebab, resolveImport, imports, allowSelfRef),
    }))
    const resolvedRet = resolveTypeIr(
      ir.returnType,
      scopeHeads,
      selfKebab,
      resolveImport,
      imports,
      allowSelfRef,
    )
    return {
      kind: 'task',
      params: resolvedParams,
      returnType: resolvedRet,
      isAsync: ir.isAsync,
    }
  }

  if (ir.kind === 'ref') {
    if (scopeHeads.has(ir.shortKebab)) {
      return makeSimple(ir.shortKebab)
    }
    if (allowSelfRef && (ir.shortKebab === selfKebab || ir.qualifiedKebab === selfKebab)) {
      return makeSimple(selfKebab)
    }
    if (BUILTIN_TYPES.has(ir.shortKebab) && ir.rawName === ir.shortKebab) {
      return makeSimple(ir.shortKebab)
    }

    const found = resolveImport(ir.qualifiedKebab, ir.shortKebab)
    if (!found) {
      return makeSimple('dynamic')
    }

    if (!allowSelfRef || found.kebab !== selfKebab) {
      imports.set(found.kebab, found.importPath)
    }

    if (found.headCount > 0 && ir.args.length > 0) {
      const capped = ir.args
        .slice(0, found.headCount)
        .map(arg => resolveTypeIr(arg, scopeHeads, selfKebab, resolveImport, imports, allowSelfRef))
      return makeGeneric(found.kebab, capped)
    }
    return makeSimple(found.kebab)
  }

  return makeSimple('dynamic')
}

function isSimpleType(ir) {
  return ir && ir.kind === 'simple'
}

function emitLikeBlock(ir, indent, lines) {
  const pad = ' '.repeat(indent)
  if (!ir || ir.kind === 'simple') {
    lines.push(`${pad}like ${ir?.name ?? 'dynamic'}`)
    return
  }
  if (ir.kind === 'generic') {
    lines.push(`${pad}like ${ir.name}`)
    for (const arg of ir.args) {
      emitLikeBlock(arg, indent + 2, lines)
    }
    return
  }
  if (ir.kind === 'task') {
    lines.push(`${pad}like task`)
    if (ir.isAsync) {
      lines.push(`${pad}  mark async`)
    }
    for (const param of ir.params) {
      emitTakeBlock(param, indent + 2, lines)
    }
    emitLikeBlock(ir.returnType, indent + 2, lines)
    return
  }
  lines.push(`${pad}like dynamic`)
}

function emitTakeBlock(param, indent, lines) {
  const pad = ' '.repeat(indent)
  if (isSimpleType(param.type)) {
    lines.push(`${pad}take ${param.name}, like ${param.type.name}`)
    if (param.optional) {
      lines.push(`${pad}  need false`)
    }
    if (param.rest) {
      lines.push(`${pad}  mark rest`)
    }
  } else {
    lines.push(`${pad}take ${param.name}`)
    emitLikeBlock(param.type, indent + 2, lines)
    if (param.optional) {
      lines.push(`${pad}  need false`)
    }
    if (param.rest) {
      lines.push(`${pad}  mark rest`)
    }
  }
}

function emitLinkBlock(link, indent, lines) {
  const pad = ' '.repeat(indent)
  if (link.doc) {
    lines.push(`${pad}# ${link.doc}`)
  }
  if (isSimpleType(link.type)) {
    lines.push(`${pad}link ${link.kebab}, like ${link.type.name}`)
    lines.push(`${pad}  name '${escapeTermText(link.hostName)}'`)
    if (link.optional) {
      lines.push(`${pad}  need false`)
    }
  } else {
    lines.push(`${pad}link ${link.kebab}`)
    emitLikeBlock(link.type, indent + 2, lines)
    lines.push(`${pad}  name '${escapeTermText(link.hostName)}'`)
    if (link.optional) {
      lines.push(`${pad}  need false`)
    }
  }
}

function emitTaskBlock(task, indent, lines) {
  const pad = ' '.repeat(indent)
  if (task.doc) {
    lines.push(`${pad}# ${task.doc}`)
  }
  lines.push(`${pad}task ${task.kebab}, name '${escapeTermText(task.hostName)}'`)
  for (const h of task.heads) {
    lines.push(`${pad}  head ${h}`)
  }
  if (task.isAsync) {
    lines.push(`${pad}  mark async`)
  }
  for (const param of task.params) {
    emitTakeBlock(param, indent + 2, lines)
  }
  emitLikeBlock(task.returnType, indent + 2, lines)
}

export function emitSymbolFile(record, resolveImport, hostAnchor = null) {
  const imports = new Map()
  const selfKebab = record.kebab

  const bodyLines = []

  if (record.kind === 'form') {
    const formHeads = new Set(record.heads)
    const resolvedBases = []
    const seenBases = new Set()
    for (const baseRef of record.bases) {
      const found = resolveImport(baseRef.qualifiedKebab, baseRef.shortKebab, {
        formsOnly: true,
      })
      if (
        found &&
        found.kebab !== selfKebab &&
        !BUILTIN_TYPES.has(found.kebab) &&
        !seenBases.has(found.kebab)
      ) {
        seenBases.add(found.kebab)
        imports.set(found.kebab, found.importPath)
        resolvedBases.push(found.kebab)
      }
    }

    const resolvedLinks = record.links.map(link => ({
      ...link,
      type: resolveTypeIr(link.type, formHeads, selfKebab, resolveImport, imports),
    }))

    const resolvedTasks = []
    const seenTaskSigs = new Set()
    for (const task of record.tasks) {
      const taskHeads = new Set([...formHeads, ...task.heads])
      const resolvedParams = task.params.map(p => ({
        ...p,
        type: resolveTypeIr(p.type, taskHeads, selfKebab, resolveImport, imports),
      }))
      const resolvedRet = resolveTypeIr(
        task.returnType,
        taskHeads,
        selfKebab,
        resolveImport,
        imports,
      )
      const sigKey = `${task.kebab}(${resolvedParams.map(p => `${p.name}:${typeIrKey(p.type)}:${p.optional}:${p.rest}`).join(',')})->${task.isAsync}:${typeIrKey(resolvedRet)}`
      if (seenTaskSigs.has(sigKey)) continue
      seenTaskSigs.add(sigKey)
      resolvedTasks.push({
        ...task,
        params: resolvedParams,
        returnType: resolvedRet,
      })
    }

    const resolvedAlias = record.aliasType
      ? resolveTypeIr(record.aliasType, formHeads, selfKebab, resolveImport, imports)
      : null

    if (record.doc) {
      bodyLines.push(`# ${record.doc}`)
    }
    bodyLines.push(`form ${record.kebab}, name '${escapeTermText(record.hostName)}'`)

    for (const h of record.heads) {
      bodyLines.push(`  head ${h}`)
    }
    for (const b of resolvedBases) {
      bodyLines.push(`  base ${b}`)
    }
    if (record.cases && record.cases.length > 0) {
      const allTextCases = record.cases.every(c => c.textValue !== undefined)
      if (allTextCases) {
        bodyLines.push('  mark text')
      }
      for (const c of record.cases) {
        if (c.textValue !== undefined) {
          bodyLines.push(`  case ${c.kebab}, text '${escapeTermText(c.textValue)}'`)
        } else if (c.numValue !== undefined) {
          bodyLines.push(`  case ${c.kebab}, mark ${c.numValue}`)
        } else {
          bodyLines.push(`  case ${c.kebab}`)
        }
      }
    }
    if (
      resolvedAlias &&
      resolvedLinks.length === 0 &&
      resolvedTasks.length === 0 &&
      (!record.cases || record.cases.length === 0)
    ) {
      emitLikeBlock(resolvedAlias, 2, bodyLines)
    }
    for (const link of resolvedLinks) {
      emitLinkBlock(link, 2, bodyLines)
    }
    for (const task of resolvedTasks) {
      emitTaskBlock(task, 2, bodyLines)
    }
  } else if (record.kind === 'task') {
    const seenTaskSigs = new Set()
    const resolvedOverloads = []
    for (const overload of record.overloads) {
      const taskHeads = new Set(overload.heads)
      const resolvedParams = overload.params.map(p => ({
        ...p,
        type: resolveTypeIr(p.type, taskHeads, selfKebab, resolveImport, imports, false),
      }))
      const resolvedRet = resolveTypeIr(
        overload.returnType,
        taskHeads,
        selfKebab,
        resolveImport,
        imports,
        false,
      )
      const sigKey = `${overload.kebab}(${resolvedParams.map(p => `${p.name}:${typeIrKey(p.type)}:${p.optional}:${p.rest}`).join(',')})->${overload.isAsync}:${typeIrKey(resolvedRet)}`
      if (seenTaskSigs.has(sigKey)) continue
      seenTaskSigs.add(sigKey)
      resolvedOverloads.push({
        ...overload,
        params: resolvedParams,
        returnType: resolvedRet,
      })
    }
    for (let i = 0; i < resolvedOverloads.length; i += 1) {
      if (i > 0) bodyLines.push('')
      emitTaskBlock(resolvedOverloads[i], 0, bodyLines)
    }
  } else if (record.kind === 'host') {
    const resolvedType = resolveTypeIr(
      record.type,
      new Set(),
      selfKebab,
      resolveImport,
      imports,
      false,
    )
    if (record.doc) {
      bodyLines.push(`# ${record.doc}`)
    }
    bodyLines.push(`host ${record.kebab}, name '${escapeTermText(record.hostName)}'`)
    emitLikeBlock(resolvedType, 2, bodyLines)
  }

  // Group imports by module path (sorted cleanly).
  const byPath = new Map()
  for (const [symbolName, importPath] of imports.entries()) {
    if (!byPath.has(importPath)) byPath.set(importPath, new Set())
    byPath.get(importPath).add(symbolName)
  }

  const sortedPaths = [...byPath.keys()].sort((a, b) => {
    const rank = p =>
      p.startsWith('@term/base/') ? 0 : p.startsWith('@term/platform/shared/') ? 1 : 2
    const ra = rank(a)
    const rb = rank(b)
    if (ra !== rb) return ra - rb
    return a.localeCompare(b)
  })

  const headerLines = []
  for (const importPath of sortedPaths) {
    headerLines.push(`load ${importPath}`)
    const names = [...byPath.get(importPath)].sort()
    for (const n of names) {
      headerLines.push(`  find ${n}`)
    }
    headerLines.push('')
  }

  if (hostAnchor && hostAnchor.module && hostAnchor.alias) {
    headerLines.push('dock load')
    headerLines.push(
      `  load '${escapeTermText(hostAnchor.module)}', name ${hostAnchor.alias}`,
    )
    headerLines.push('')
  }

  const allLines = [...headerLines, ...bodyLines]
  return `${allLines.join('\n')}\n`
}

export function emitBarrelFile(importPaths) {
  const unique = [...new Set(importPaths)].sort()
  if (unique.length === 0) return ''
  return `${unique.map(p => `bear ${p}`).join('\n\n')}\n`
}
