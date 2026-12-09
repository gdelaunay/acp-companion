// CI (release.yml): creates the tag release on the current forge and attaches the packed .tgz —
// Forgejo (Gitea API, multipart upload) or GitHub (REST API + uploads). Both provide the same
// context (GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_REF_NAME, GITHUB_TOKEN); server_url decides.
//
//   node scripts/ci-release.mjs --dir artifacts
//
// Idempotent: release created when missing, same-named asset replaced on a tag re-run. The npm
// registry is the install channel; the asset is the archive.

import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const PACKAGE = pkg.name
const REGISTRY = pkg.publishConfig.registry

const arg = (name) => {
  const i = process.argv.indexOf(name)
  return i > -1 ? process.argv[i + 1] : null
}

const server = process.env.GITHUB_SERVER_URL || 'https://github.com'
const repo = process.env.GITHUB_REPOSITORY
const tag = process.env.GITHUB_REF_NAME
const token = process.env.GITHUB_TOKEN
const dir = resolve(arg('--dir') || 'artifacts')

if (!repo || !tag || !token) {
  console.error('Missing CI context (GITHUB_REPOSITORY, GITHUB_REF_NAME, GITHUB_TOKEN).')
  process.exit(1)
}

const github = server.includes('github.com')
const base = github ? 'https://api.github.com' : `${server}/api/v1`
const headers = {
  authorization: github ? `Bearer ${token}` : `token ${token}`,
  accept: 'application/json',
}

const version = tag.replace(/^v/, '')
const body = [
  `\`${PACKAGE}\` version \`${version}\`.`,
  '',
  '```bash',
  `npm config set "${PACKAGE.split('/')[0]}:registry" ${REGISTRY}`,
  `npm install -g ${PACKAGE}@${version}`,
  '```',
  '',
  `The \`.tgz\` below is the same archive: \`npm install -g ./<file>.tgz\` works without the registry.`,
].join('\n')

const api = (path, options = {}) =>
  fetch(`${base}${path}`, { ...options, headers: { ...headers, ...options.headers } })

// Tag release: created when missing (a re-run finds it as is).
let release
const found = await api(`/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`)
if (found.ok) {
  release = await found.json()
} else {
  const created = await api(`/repos/${repo}/releases`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tag_name: tag, name: `acp-companion ${version}`, body }),
  })
  if (created.ok) release = await created.json()
  else {
    const retry = await api(`/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`)
    if (!retry.ok) throw new Error(`Release failed: ${created.status} ${await created.text()}`)
    release = await retry.json()
  }
}
console.log(`Release ${tag}: id ${release.id} (${github ? 'GitHub' : 'Forgejo'}).`)

const files = readdirSync(dir).filter((f) => f.endsWith('.tgz')).sort()
if (files.length === 0) throw new Error(`No .tgz in ${dir}.`)

// Same-named asset (tag re-run): deleted before re-upload.
const listed = await api(`/repos/${repo}/releases/${release.id}/assets?per_page=100`)
const existing = listed.ok ? await listed.json() : []
for (const asset of Array.isArray(existing) ? existing : []) {
  if (!files.includes(asset.name)) continue
  const path = github
    ? `/repos/${repo}/releases/assets/${asset.id}`
    : `/repos/${repo}/releases/${release.id}/assets/${asset.id}`
  const deleted = await api(path, { method: 'DELETE' })
  if (!deleted.ok) throw new Error(`Delete ${asset.name}: ${deleted.status} ${await deleted.text()}`)
  console.log(`Existing asset ${asset.name} deleted (re-run).`)
}

for (const name of files) {
  const bytes = readFileSync(join(dir, name))
  let upload
  if (github) {
    upload = await fetch(
      `https://uploads.github.com/repos/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`,
      { method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream' }, body: bytes },
    )
  } else {
    const form = new FormData()
    form.append('attachment', new Blob([bytes]), name)
    upload = await api(`/repos/${repo}/releases/${release.id}/assets`, { method: 'POST', body: form })
  }
  if (!upload.ok) throw new Error(`Upload ${name}: ${upload.status} ${await upload.text()}`)
  console.log(`${name} (${bytes.length} bytes) attached to ${tag}.`)
}
