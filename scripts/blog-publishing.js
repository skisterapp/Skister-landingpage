'use strict'

// Keep website-only options with the revision so the existing post API and history work unchanged.
const BlogPublishing = (() => {
  const marker = /<!--skister-blog:v1:(auto|show|hide):([0-9T:Z.\-]*)-->\s*$/
  function read(html = '') {
    const match = html.match(marker)
    const updated = match?.[2] || ''
    return {
      html: html.replace(marker, ''),
      hero: match?.[1] || 'auto',
      updated: Number.isFinite(Date.parse(updated)) ? new Date(updated).toISOString() : '',
    }
  }

  function write(html, hero, updated) {
    const body = read(html).html
    if (!['auto', 'show', 'hide'].includes(hero)) throw Error('Invalid image setting')
    if (hero === 'auto' && !updated) return body
    return body + '<!--skister-blog:v1:' + hero + ':' + (updated ? new Date(updated).toISOString() : '') + '-->'
  }

  // Never insert markup, scripts or attributes supplied by an embed snippet.
  function mapUrl(input) {
    const raw = input.trim()
    const src = raw.match(/^<iframe\s[^>]*?\ssrc\s*=\s*["']([^"']+)["']/i)?.[1] ||
      raw.match(/^<iframe\s+src=["']([^"']+)["']/i)?.[1] || raw
    const m = src.match(/^https:\/\/datawrapper\.dwcdn\.net\/([A-Za-z0-9]{5,12})\/(?:([1-9]\d{0,7})\/?)?(?:\?[^\s]*)?$/)
    return m ? 'https://datawrapper.dwcdn.net/' + m[1] + '/' + (m[2] ? m[2] + '/' : '') : ''
  }

  function renderMaps(html) {
    return html.replace(/<a href="([^"]+)" data-skister-map="1">Interactive map<\/a>/g, (link, src) => {
      const url = mapUrl(src)
      if (!url) throw Error('Invalid Datawrapper map')
      return '<iframe title="Interactive map" src="' + url + '" loading="lazy" ' +
        'style="display:block;width:100%;height:clamp(420px,75vh,720px);border:0" ' +
        'sandbox="allow-scripts allow-same-origin allow-popups" referrerpolicy="no-referrer"></iframe>' +
        '<a href="' + url + '" target="_blank" rel="noopener noreferrer">Open map ↗</a>'
    })
  }
  return { read, write, mapUrl, renderMaps }
})()
if (typeof module !== 'undefined') module.exports = BlogPublishing
