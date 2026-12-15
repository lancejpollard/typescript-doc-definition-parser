import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const USER_AGENT = 'ClueSurf/1.0'
const localRequire = createRequire(import.meta.url)

function resolveFallbackTypescriptLib(cliPath) {
  if (cliPath) return path.resolve(cliPath)
  if (process.env.TYPESCRIPT_LIB_DIR) return path.resolve(process.env.TYPESCRIPT_LIB_DIR)
  try {
    return path.join(path.dirname(localRequire.resolve('typescript/package.json')), 'lib')
  } catch {
    return null
  }
}

function resolveFallbackTypesNode(cliPath) {
  if (cliPath) return path.resolve(cliPath)
  if (process.env.TYPES_NODE_DIR) return path.resolve(process.env.TYPES_NODE_DIR)
  try {
    return path.dirname(localRequire.resolve('@types/node/package.json'))
  } catch {
    return null
  }
}

function parseArguments(argv) {
  const result = {
    sources: path.join(SCRIPT_DIR, 'sources'),
    offline: false,
    typescriptLib: null,
    typesNode: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--sources' && i + 1 < argv.length) {
      result.sources = path.resolve(argv[i + 1])
      i += 1
    } else if (token === '--typescript-lib' && i + 1 < argv.length) {
      result.typescriptLib = argv[i + 1]
      i += 1
    } else if (token === '--types-node' && i + 1 < argv.length) {
      result.typesNode = argv[i + 1]
      i += 1
    } else if (token === '--offline') {
      result.offline = true
    }
  }
  return result
}

function readNullTerminated(buffer, start, end) {
  let limit = start
  while (limit < end && buffer[limit] !== 0) {
    limit += 1
  }
  return buffer.subarray(start, limit).toString('utf8')
}

function parseTarSize(buffer, start, end) {
  if ((buffer[start] & 0x80) !== 0) {
    let size = 0n
    for (let i = start + 1; i < end; i += 1) {
      size = (size << 8n) | BigInt(buffer[i])
    }
    return Number(size)
  }
  const raw = readNullTerminated(buffer, start, end).trim()
  return raw ? parseInt(raw, 8) : 0
}

function parsePaxHeaders(text) {
  const map = new Map()
  let index = 0
  while (index < text.length) {
    const space = text.indexOf(' ', index)
    if (space === -1) break
    const length = parseInt(text.slice(index, space), 10)
    if (!Number.isFinite(length) || length <= 0) break
    const record = text.slice(space + 1, index + length)
    const eq = record.indexOf('=')
    if (eq !== -1) {
      const key = record.slice(0, eq)
      const value = record.slice(eq + 1).replace(/\n$/, '')
      map.set(key, value)
    }
    index += length
  }
  return map
}

function extractTarEntries(tarBuffer) {
  const entries = []
  let offset = 0
  let nextLongName = null
  let nextPax = null

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512)
    let allZero = true
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false
        break
      }
    }
    if (allZero) break

    const rawName = readNullTerminated(header, 0, 100)
    const prefix = readNullTerminated(header, 345, 500)
    const typeFlag = String.fromCharCode(header[156])
    const size = parseTarSize(header, 124, 136)

    const dataStart = offset + 512
    const dataEnd = dataStart + size
    const data = tarBuffer.subarray(dataStart, dataEnd)
    offset = dataStart + Math.ceil(size / 512) * 512

    if (typeFlag === 'L') {
      nextLongName = data.toString('utf8').replace(/\0+$/, '')
      continue
    }
    if (typeFlag === 'x') {
      nextPax = parsePaxHeaders(data.toString('utf8'))
      continue
    }
    if (typeFlag === 'g') {
      continue
    }

    let entryPath = prefix ? `${prefix}/${rawName}` : rawName
    if (nextLongName) {
      entryPath = nextLongName
      nextLongName = null
    }
    if (nextPax) {
      if (nextPax.has('path')) {
        entryPath = nextPax.get('path')
      }
      nextPax = null
    }

    if (typeFlag === '0' || typeFlag === '\0') {
      entries.push({ path: entryPath, data })
    }
  }

  return entries
}

async function fetchNpmPackage(packageName, versionTag = 'latest') {
  const registryUrl = `https://registry.npmjs.org/${packageName}/${versionTag}`
  const metaResponse = await fetch(registryUrl, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
  })
  if (!metaResponse.ok) {
    throw new Error(
      `Registry request failed for ${packageName}@${versionTag}: HTTP ${metaResponse.status}`,
    )
  }
  const metadata = await metaResponse.json()
  const tarballUrl = metadata.dist?.tarball
  if (!tarballUrl) {
    throw new Error(`No dist.tarball found for ${packageName}@${versionTag}`)
  }

  const tarResponse = await fetch(tarballUrl, {
    headers: { 'User-Agent': USER_AGENT },
  })
  if (!tarResponse.ok) {
    throw new Error(
      `Tarball download failed for ${packageName}@${versionTag}: HTTP ${tarResponse.status}`,
    )
  }

  const compressed = Buffer.from(await tarResponse.arrayBuffer())
  const tarBuffer = zlib.gunzipSync(compressed)
  const entries = extractTarEntries(tarBuffer)

  return {
    name: metadata.name,
    version: metadata.version,
    tarball: tarballUrl,
    shasum: metadata.dist?.shasum ?? null,
    optionalDependencies: metadata.optionalDependencies ?? {},
    entries,
  }
}

function stripTopSegment(entryPath) {
  const normalized = entryPath.replace(/^\.\//, '')
  const slash = normalized.indexOf('/')
  return slash === -1 ? normalized : normalized.slice(slash + 1)
}

function writeFilteredEntries(entries, stripSubdir, filterFn, destinationDir) {
  fs.mkdirSync(destinationDir, { recursive: true })
  const written = []
  for (const entry of entries) {
    const afterRoot = stripTopSegment(entry.path)
    if (stripSubdir && !afterRoot.startsWith(stripSubdir)) continue
    const relative = stripSubdir ? afterRoot.slice(stripSubdir.length) : afterRoot
    if (!relative || !filterFn(relative)) continue
    const targetPath = path.join(destinationDir, relative)
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    fs.writeFileSync(targetPath, entry.data)
    written.push(relative)
  }
  written.sort()
  return written
}

function copyDirectoryFiltered(sourceDir, destinationDir, filterFn, base = '') {
  const written = []
  if (!fs.existsSync(sourceDir)) return written
  fs.mkdirSync(destinationDir, { recursive: true })
  for (const dirent of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const srcPath = path.join(sourceDir, dirent.name)
    const relPath = base ? `${base}/${dirent.name}` : dirent.name
    if (dirent.isDirectory()) {
      written.push(
        ...copyDirectoryFiltered(
          srcPath,
          path.join(destinationDir, dirent.name),
          filterFn,
          relPath,
        ),
      )
    } else if (dirent.isFile() && filterFn(relPath)) {
      const dstPath = path.join(destinationDir, dirent.name)
      fs.mkdirSync(path.dirname(dstPath), { recursive: true })
      fs.copyFileSync(srcPath, dstPath)
      written.push(relPath)
    }
  }
  written.sort()
  return written
}

function readPackageVersion(packageJsonPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
    return parsed.version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

async function fetchTypescript(sourcesDir, options) {
  const destinationDir = path.join(sourcesDir, 'typescript')
  const filter = relative =>
    !relative.includes('/') &&
    relative.startsWith('lib.') &&
    relative.endsWith('.d.ts')

  if (!options.offline) {
    try {
      const pkg = await fetchNpmPackage('typescript')
      let files = writeFilteredEntries(
        pkg.entries,
        'lib/',
        filter,
        destinationDir,
      )
      let tarball = pkg.tarball
      let shasum = pkg.shasum

      // TypeScript 7+ ships lib.*.d.ts inside its platform subpackage.
      if (files.length === 0) {
        const subPackages = Object.keys(pkg.optionalDependencies).filter(name =>
          name.startsWith('@typescript/typescript-'),
        )
        const preferred =
          subPackages.find(n => n.includes('darwin-arm64')) ??
          subPackages.find(n => n.includes('linux-x64')) ??
          subPackages[0]
        if (preferred) {
          const subVersion = pkg.optionalDependencies[preferred]
          const subPkg = await fetchNpmPackage(preferred, subVersion)
          files = writeFilteredEntries(
            subPkg.entries,
            'lib/',
            filter,
            destinationDir,
          )
          tarball = subPkg.tarball
          shasum = subPkg.shasum
        }
      }

      if (files.length === 0) {
        throw new Error(`No lib.*.d.ts files found in typescript@${pkg.version}`)
      }

      return {
        source: 'npm',
        version: pkg.version,
        tarball,
        shasum,
        directory: 'sources/typescript',
        fileCount: files.length,
        files,
      }
    } catch (error) {
      console.warn(
        `[fetch] npm fetch failed for typescript (${error.message}); falling back to local installation`,
      )
    }
  }

  const fallbackLib = resolveFallbackTypescriptLib(options.typescriptLib)
  if (!fallbackLib || !fs.existsSync(fallbackLib)) {
    throw new Error(
      'Unable to locate local TypeScript lib directory. Pass --typescript-lib <path> or set TYPESCRIPT_LIB_DIR.',
    )
  }
  const files = copyDirectoryFiltered(fallbackLib, destinationDir, filter)
  const version = readPackageVersion(path.resolve(fallbackLib, '..', 'package.json'))
  return {
    source: 'local-fallback',
    version,
    tarball: null,
    shasum: null,
    directory: 'sources/typescript',
    fileCount: files.length,
    files,
  }
}

async function fetchTypesNode(sourcesDir, options) {
  const destinationDir = path.join(sourcesDir, 'node')
  const filter = relative => relative.endsWith('.d.ts')

  if (!options.offline) {
    try {
      const pkg = await fetchNpmPackage('@types/node')
      const files = writeFilteredEntries(
        pkg.entries,
        '',
        filter,
        destinationDir,
      )
      if (files.length === 0) {
        throw new Error(`No .d.ts files found in @types/node@${pkg.version}`)
      }
      return {
        source: 'npm',
        version: pkg.version,
        tarball: pkg.tarball,
        shasum: pkg.shasum,
        directory: 'sources/node',
        fileCount: files.length,
        files,
      }
    } catch (error) {
      console.warn(
        `[fetch] npm fetch failed for @types/node (${error.message}); falling back to local installation`,
      )
    }
  }

  const fallbackNode = resolveFallbackTypesNode(options.typesNode)
  if (!fallbackNode || !fs.existsSync(fallbackNode)) {
    throw new Error(
      'Unable to locate local @types/node directory. Pass --types-node <path> or set TYPES_NODE_DIR.',
    )
  }
  const files = copyDirectoryFiltered(fallbackNode, destinationDir, filter)
  const version = readPackageVersion(path.resolve(fallbackNode, 'package.json'))
  return {
    source: 'local-fallback',
    version,
    tarball: null,
    shasum: null,
    directory: 'sources/node',
    fileCount: files.length,
    files,
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  fs.mkdirSync(options.sources, { recursive: true })

  console.log('[fetch] Fetching latest TypeScript and @types/node definitions...')
  const [typescriptInfo, nodeInfo] = await Promise.all([
    fetchTypescript(options.sources, options),
    fetchTypesNode(options.sources, options),
  ])

  const manifest = {
    fetchedAt: new Date().toISOString(),
    typescript: {
      source: typescriptInfo.source,
      version: typescriptInfo.version,
      tarball: typescriptInfo.tarball,
      shasum: typescriptInfo.shasum,
      directory: typescriptInfo.directory,
      fileCount: typescriptInfo.fileCount,
    },
    node: {
      source: nodeInfo.source,
      version: nodeInfo.version,
      tarball: nodeInfo.tarball,
      shasum: nodeInfo.shasum,
      directory: nodeInfo.directory,
      fileCount: nodeInfo.fileCount,
    },
  }

  const manifestPath = path.join(options.sources, 'manifest.json')
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  console.log(
    `[fetch] typescript@${typescriptInfo.version} (${typescriptInfo.source}): ${typescriptInfo.fileCount} .d.ts files`,
  )
  console.log(
    `[fetch] @types/node@${nodeInfo.version} (${nodeInfo.source}): ${nodeInfo.fileCount} .d.ts files`,
  )
  console.log('[fetch] Wrote sources/manifest.json')
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
