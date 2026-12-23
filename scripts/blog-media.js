'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

// Keep pasted images out of the HTML. Only publish supported raster files.
function extractImages(html, dir, title) {
  let heading = title
  return html.replace(/<h[1-6]\b[^>]*>(.*?)<\/h[1-6]>|<img\b[^>]*>/gi, (tag, text) => {
    if (text !== undefined) {
      heading = text.replace(/<[^>]*>/g, '').trim() || title
      return tag
    }
    const source = tag.match(/\ssrc\s*=\s*(["'])data:image\/([^"']+)\1/i)
    if (!source) return tag
    const match = source[2].match(/^(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+=*)$/i)
    if (!match) throw Error('Unsupported pasted image in ' + dir)
    const ext = match[1].toLowerCase()
    const bytes = Buffer.from(match[2], 'base64')
    const signatures = { png: '89504e470d0a1a0a', jpeg: 'ffd8ff', gif: '47494638', webp: '52494646' }
    if (!bytes.subarray(0, 8).toString('hex').startsWith(signatures[ext]) ||
        (ext === 'webp' && bytes.toString('ascii', 8, 12) !== 'WEBP')) throw Error('Invalid image in ' + dir)
    const name = 'inline-' + createHash('sha256').update(bytes).digest('hex').slice(0, 24) + '.' + ext
    fs.writeFileSync(path.join(dir, name), bytes)
    const alt = heading.replace(/[&"<>]/g, c => '&#' + c.charCodeAt(0) + ';')
    let img = tag.replace(source[0], ' src="./' + name + '"')
    if (!/\salt\s*=/i.test(img)) img = img.replace(/^<img/i, '<img alt=""')
    return img.replace(/\salt\s*=\s*(["'])\s*\1/i, () => ' alt="' + alt + '"')
  })
}
module.exports = { extractImages }
