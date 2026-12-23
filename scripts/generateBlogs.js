#!/usr/bin/env node
/**
 * Static blog generator for Skister (SeaDays-style).
 * Fetches posts with forWebsite=1, merges site SEO + per-post SEO overrides,
 * writes blog/{slug}/index.html, blog/{slug}.html redirects, blog/index.html, sitemap.xml.
 *
 * Usage: SUPABASE_ANON_KEY=... node scripts/generateBlogs.js
 * Optional: SKISTER_SITE_URL=https://skister.app
 */
'use strict'

const publishing = require('./blog-publishing')
const { extractImages } = require('./blog-media')
const fs = require('fs')
const path = require('path')
const {
  loadAdsConfig,
  isAdsLive,
  injectInContentAds,
  buildEndOfArticleAdHtml,
  adsClientScriptTag,
  adsenseAccountMetaTag,
  adsCss,
  countWordsFromHtml,
} = require('./blogAds')
const { faviconAssetVersion } = require('./brand-tokens')
const { BLOG_PROSE_TABLE_CSS, normalizeBlogTablesInHtml } = require('./blog-table-normalize')
const { normalizeBlogBodyHeadingsInHtml } = require('./blog-heading-normalize')
const { resolvePostSeoMeta } = require('./blog-meta-refine')
const { applyBlogImageAltAttributes } = require('./blog-image-alt')
const { defaultOgImageUrl } = require('./site-social-defaults')
const {
  getStaticLegalSitemapUrls,
  getImpressumFooterLinkHtml,
  getUnpublishedImpressumRobotsDisallow,
} = require('./legal-public-urls')
const { DEVELOPER_CREDIT_HTML } = require('./developer-credit')
const {
  assertProposalBundleComplete,
  applyCmsProposalsToArticleHtml,
  isManagedSlug,
} = require('./cms-proposals/cms-proposal-engine')

const SUPABASE_URL = process.env.SKISTER_SUPABASE_URL || 'https://ayomhapkzckbhgwxenwr.supabase.co'
const FAVICON_V = faviconAssetVersion
const ANON_KEY = process.env.SUPABASE_ANON_KEY || ''
const EDGE = `${SUPABASE_URL}/functions/v1/make-server-080ebf84`
const SITE_URL = (process.env.SKISTER_SITE_URL || 'https://skister.app').replace(/\/$/, '')
const OUT = path.join(__dirname, '..')
const BLOG_IMAGES_PUBLIC_BASE =
  `${SUPABASE_URL}/storage/v1/object/public/make-080ebf84-blog-images`
const ADS_CONFIG = loadAdsConfig(OUT)

/** Google Preferred Sources — https://developers.google.com/search/docs/appearance/preferred-sources */
const PREFERRED_SOURCES_HEAD = [
  '<link rel="preconnect" href="https://news.google.com" crossorigin>',
  '<script async src="https://news.google.com/swg/js/v1/publisher.js"></script>',
].join('\n  ')

const PREFERRED_SOURCES_CSS = [
  '.preferred-sources-section { margin-bottom:1.5rem; padding-bottom:1.5rem; border-bottom:1px solid var(--border-color); }',
  '.preferred-sources-lead { color:var(--text-gray); font-size:0.95rem; margin:0 0 0.85rem; line-height:1.5; max-width:42ch; }',
  '.preferred-sources-section [google-add-preferred-source-btn] { display:inline-block; max-width:100%; }',
].join('\n    ')

const PREFERRED_SOURCES_ENGAGEMENT_HTML = [
  '<section class="preferred-sources-section" aria-label="Add Skister as a preferred source in Google Search">',
  '  <p class="preferred-sources-lead">Get ski tips and guides from Skister in Google Search.</p>',
  '  <div google-add-preferred-source-btn data-theme="dark"></div>',
  '</section>',
].join('\n      ')

function stripHtml(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function toArrayFromSlugs(value) {
  if (!value) return []
  if (Array.isArray(value)) return value.map((s) => String(s || '').trim()).filter(Boolean)
  return String(value)
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function normalizeText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function blogRelPath(slug) {
  return `/blog/${encodeURIComponent(slug)}/`
}

function blogCanonicalUrl({ base, slug }) {
  return `${base}/blog/${encodeURIComponent(slug)}/`
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${ANON_KEY}`,
      ...init.headers,
    },
  })
  const text = await res.text()
  let data = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`Invalid JSON from ${url}: ${text.slice(0, 120)}`)
  }
  if (!res.ok) {
    throw new Error(data.error || `${res.status} ${url}`)
  }
  return data
}

/** When /site-seo is missing on the deployed Edge Function (404), use defaults. */
async function fetchSiteSeoSafe() {
  const url = `${EDGE}/site-seo`
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${ANON_KEY}` },
  })
  const text = await res.text()
  if (!res.ok) {
    console.warn(`site-seo returned ${res.status}; using generator defaults for blog index meta.`)
    return {}
  }
  try {
    const data = text ? JSON.parse(text) : {}
    return data.seo || {}
  } catch {
    console.warn('site-seo: invalid JSON; using defaults.')
    return {}
  }
}

function detectContentLang({ title, description, bodyHtml }) {
  const sample = normalizeText(`${title || ''} ${description || ''} ${stripHtml(bodyHtml || '').slice(0, 1200)}`)
  if (/[äöüß]|skigebiet|skiverleih|skifahren|ausrüstung|schweiz|österreich/.test(sample)) return 'de'
  return 'en'
}

function topicKeyFromPost(p) {
  const blob = normalizeText(`${p.slug || ''} ${p.title || ''} ${p.metaDescription || ''}`)
  if (/(skiverleih|verleih|mieten|leihen|rental)/.test(blob)) return 'rentals'
  if (/(kind|kinder|familie|eltern|kindergarten|kids|child)/.test(blob)) return 'kids'
  if (/(anfänger|lernen|beginner|erste|basics)/.test(blob)) return 'beginners'
  if (/(skischuh|bindung|helm|ausrüstung|equipment|z-wert|skiwachs)/.test(blob)) return 'gear'
  if (/(kosten|preis|budget|sparen|cost)/.test(blob)) return 'costs'
  if (/(skigebiet|resort|alpen|urlaub|reise|trip|rodel)/.test(blob)) return 'trips'
  return 'general'
}

function pickRelatedPosts({ current, pool, limit = 5 }) {
  const topic = topicKeyFromPost(current)
  const scored = (pool || [])
    .filter((p) => p && p.slug && p.slug !== current.slug)
    .map((p) => {
      let score = 0
      if (topicKeyFromPost(p) === topic) score += 5
      const a = normalizeText(current.title || '')
      const b = normalizeText(p.title || '')
      const tokens = a.split(' ').filter((t) => t.length > 4).slice(0, 8)
      for (const t of tokens) {
        if (b.includes(t)) score += 1
      }
      const age = Date.parse(p.publishedTime || '') || 0
      return { p, score, age }
    })
    .sort((x, y) => y.score - x.score || y.age - x.age)
  const out = []
  const seen = new Set()
  for (const row of scored) {
    if (out.length >= limit) break
    if (seen.has(row.p.slug)) continue
    seen.add(row.p.slug)
    out.push(row.p)
  }
  return out
}

function buildStaticRelatedHtml(relatedPosts) {
  const items = (relatedPosts || [])
    .filter((p) => p && p.slug && p.title)
    .slice(0, 5)
  if (!items.length) return ''
  const lis = items
    .map((p) => {
      const href = blogRelPath(p.slug)
      return `<li><a href="${escapeHtml(href)}">${escapeHtml(p.title)}</a></li>`
    })
    .join('\n      ')
  return [
    '<aside class="related-posts-static" aria-label="Ähnliche Artikel">',
    '  <h2>Ähnliche Artikel</h2>',
    `  <ul>\n      ${lis}\n    </ul>`,
    '</aside>',
  ].join('\n    ')
}

function buildSoftProductCtaHtml({ topic }) {
  if (topic === 'general') return ''
  return [
    '<aside class="product-soft-cta" aria-label="Skister">',
    '  <p>Ski- und Outdoor-Ausrüstung im Freundes- oder Familienkreis teilen statt jedes Mal neu kaufen?',
    '  <a href="/#download">Skister</a> hilft dir, Inventar und Übergaben in deinem privaten Netzwerk zu organisieren.</p>',
    '</aside>',
  ].join(' ')
}

function articleJsonLd({
  title,
  description,
  canonical,
  imageUrl,
  author,
  publishedTime,
  modifiedTime,
  lang,
}) {
  const publisher = {
    '@type': 'Organization',
    name: 'Skister',
    url: 'https://skister.app/',
    logo: {
      '@type': 'ImageObject',
      url: 'https://skister.app/assets/skister-app-icon.png',
    },
  }
  const article = {
    '@type': 'BlogPosting',
    headline: title || '',
    description: description || undefined,
    datePublished: publishedTime || undefined,
    dateModified: modifiedTime || publishedTime || undefined,
    inLanguage: lang || 'de',
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': canonical,
    },
    author: { '@type': 'Organization', name: author || 'Skister' },
    publisher,
  }
  if (imageUrl) article.image = [imageUrl]

  const breadcrumb = {
    '@type': 'BreadcrumbList',
    itemListElement: [
      {
        '@type': 'ListItem',
        position: 1,
        name: 'Home',
        item: 'https://skister.app/',
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: 'Blog',
        item: 'https://skister.app/blog/',
      },
      {
        '@type': 'ListItem',
        position: 3,
        name: title || 'Article',
        item: canonical,
      },
    ],
  }

  return JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [article, breadcrumb],
  })
}

function blogIndexJsonLd({ title, description, canonical, posts }) {
  const itemListElement = (posts || []).slice(0, 40).map((p, i) => ({
    '@type': 'ListItem',
    position: i + 1,
    url: blogCanonicalUrl({ base: 'https://skister.app', slug: p.slug }),
    name: p.title || p.slug,
  }))
  return JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Blog',
        name: title,
        description,
        url: canonical,
        inLanguage: 'de',
        publisher: {
          '@type': 'Organization',
          name: 'Skister',
          url: 'https://skister.app/',
        },
        image: {
          '@type': 'ImageObject',
          url: defaultOgImageUrl(),
        },
      },
      {
        '@type': 'ItemList',
        itemListElement,
      },
    ],
  })
}

function addLazyAttributesToBodyHtml(html) {
  if (!html || typeof html !== 'string') return ''
  // Add loading/decoding to imgs that don't already have them.
  return html.replace(/<img\b([^>]*?)>/gi, (full, attrs) => {
    const hasLoading = /\bloading\s*=/.test(attrs)
    const hasDecoding = /\bdecoding\s*=/.test(attrs)
    const nextAttrs = []
    nextAttrs.push(attrs.trim())
    if (!hasLoading) nextAttrs.push('loading="lazy"')
    if (!hasDecoding) nextAttrs.push('decoding="async"')
    return `<img ${nextAttrs.filter(Boolean).join(' ').trim()}>`
  })
}

function buildArticleFooterHtml() {
  const impressum = getImpressumFooterLinkHtml('../../')
  const parts = [
    '<a href="../../privacy.html">Datenschutz</a>',
    '<a href="../../terms.html">Nutzungsbedingungen</a>',
  ]
  if (impressum) parts.push(impressum)
  return `<footer class="article-footer"><p class="article-legal-links">${parts.join(' · ')}</p><p>${DEVELOPER_CREDIT_HTML}</p></footer>`
}

function buildArticlePage({
  hero, featuredImage, updated,
  title,
  description,
  canonical,
  robots,
  ogImage,
  siteName,
  author,
  publishedTime,
  modifiedTime,
  maxImagePreview,
  bodyHtml,
  slug,
  lang,
  relatedPostsHtml,
  softCtaHtml,
  endAdHtml,
}) {
  const mi = maxImagePreview || 'large'
  const pageLang = lang || 'de'
  const hasInlineImage = typeof bodyHtml === 'string' && /<img\b/i.test(bodyHtml)
  const heroUrl = hero === 'show' ? featuredImage : ogImage
  const featuredBlock =
    heroUrl && (hero === 'show' || (hero === 'auto' && !hasInlineImage))
      ? `<figure class="prose-featured"><img src="${escapeHtml(heroUrl)}" alt="${escapeHtml(title)}" loading="eager" decoding="async" width="1200" height="630"></figure>`
      : ''
  const adsScript = adsClientScriptTag(ADS_CONFIG)
  const adsenseMeta = adsenseAccountMetaTag(ADS_CONFIG)
  const adsStyles = isAdsLive(ADS_CONFIG) ? adsCss() : ''
  return `<!DOCTYPE html>
<html lang="${escapeHtml(pageLang)}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${adsenseMeta}
  <script src="/scripts/site-canonical.js"></script>
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <meta name="robots" content="${escapeHtml(robots)}">
  <meta name="googlebot" content="max-image-preview:${escapeHtml(mi)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(title)}">
  <meta name="twitter:description" content="${escapeHtml(description)}">
  ${ogImage ? `<meta name="twitter:image" content="${escapeHtml(ogImage)}">` : ''}
  <meta property="og:type" content="article">
  <meta property="og:locale" content="${pageLang === 'de' ? 'de_DE' : 'en_US'}">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:url" content="${escapeHtml(canonical)}">
  ${ogImage ? `<meta property="og:image" content="${escapeHtml(ogImage)}">` : ''}
  <meta property="og:site_name" content="${escapeHtml(siteName)}">
  <meta property="article:author" content="${escapeHtml(author)}">
  ${publishedTime ? `<meta property="article:published_time" content="${escapeHtml(publishedTime)}">` : ''}
  ${modifiedTime ? `<meta property="article:modified_time" content="${escapeHtml(modifiedTime)}">` : ''}
  <link rel="canonical" href="${escapeHtml(canonical)}">
  <link rel="icon" type="image/png" href="../../assets/favicon.png?v=${FAVICON_V}">
  <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css" crossorigin="anonymous" media="print" onload="this.media='all'">
  <noscript><link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css" crossorigin="anonymous"></noscript>
  ${PREFERRED_SOURCES_HEAD}
  <style>
    :root { --primary-green:#00af64; --primary-green-dark:#008f54; --primary-green-light:#61c58e; --bg-card:#1a1a1a; --text-gray:#b0b0b0; --border-color:rgba(255,255,255,0.1); }
    body { font-family: system-ui, sans-serif; background:#0a0a0a; color:#fff; line-height:1.6; max-width:760px; margin:0 auto; padding:2rem 1.25rem 4rem; }
    a { color:#00AF64; }
    .nav { margin-bottom:2rem; font-size:0.95rem; }
    .prose img { max-width:100%; height:auto; display:block; }
    .prose-featured { margin:0 0 1.5rem; }
    .prose-featured img { width:100%; height:auto; border-radius:10px; border:1px solid rgba(255,255,255,0.12); }
    .prose > h1:first-of-type { color:#00AF64; font-size:1.75rem; }
    h1 { color:#00AF64; font-size:1.75rem; }
    ${BLOG_PROSE_TABLE_CSS.trim()}
    .post-more-section { margin-top:2.5rem; padding-top:1.5rem; border-top:1px solid var(--border-color); }
    .post-nav-row { display:grid; grid-template-columns:1fr 1fr; gap:1rem; align-items:stretch; }
    .post-nav-row > div { min-width:0; }
    .post-nav-btn { display:flex; flex-direction:column; align-items:flex-start; gap:0.35rem; padding:0.85rem 1rem; background:var(--bg-card); border:1px solid var(--border-color); border-radius:10px; text-decoration:none; color:#fff; transition:border-color 0.2s, background 0.2s; min-height:4.5rem; justify-content:center; box-sizing:border-box; }
    .post-nav-btn.post-nav-next { align-items:flex-end; text-align:right; }
    .post-nav-btn:hover:not(.post-nav-empty) { border-color:var(--primary-green); background:rgba(0, 175, 100,0.08); }
    .post-nav-btn.post-nav-empty { opacity:0.45; cursor:default; pointer-events:none; }
    .post-nav-inner { display:flex; flex-direction:row; align-items:center; gap:0.75rem; width:100%; min-width:0; }
    .post-nav-btn.post-nav-next .post-nav-inner { flex-direction:row; justify-content:flex-end; }
    .post-nav-thumb { width:72px; height:48px; object-fit:cover; border-radius:6px; flex-shrink:0; background:#111; }
    .post-nav-text-col { display:flex; flex-direction:column; gap:0.25rem; min-width:0; flex:1; }
    .post-nav-label { font-size:0.7rem; text-transform:uppercase; letter-spacing:0.06em; color:var(--primary-green); font-weight:600; }
    .post-nav-title { font-size:0.9rem; color:var(--text-gray); line-height:1.35; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
    .post-nav-btn:not(.post-nav-empty) .post-nav-title { color:#fff; }
    .related-posts-details { margin-top:1.25rem; border:1px solid var(--border-color); border-radius:12px; padding:0.5rem 1rem 1rem; background:rgba(255,255,255,0.02); }
    .related-posts-details summary { cursor:pointer; color:var(--primary-green); font-weight:650; padding:0.5rem 0; list-style:none; }
    .related-posts-details summary::-webkit-details-marker { display:none; }
    .related-posts-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(140px, 1fr)); gap:1rem; margin-top:0.75rem; }
    .related-post-card { display:flex; flex-direction:column; text-decoration:none; color:inherit; background:var(--bg-card); border:1px solid var(--border-color); border-radius:10px; overflow:hidden; transition:border-color 0.2s, transform 0.2s; }
    .related-post-card:hover { border-color:var(--primary-green); transform:translateY(-2px); }
    .related-post-thumb { width:100%; aspect-ratio:16/10; object-fit:cover; background:#111; }
    .related-post-heading { font-size:0.82rem; font-weight:600; line-height:1.35; padding:0.6rem 0.7rem; color:#fff; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }
    .related-posts-static { margin-top:2rem; padding-top:1.25rem; border-top:1px solid var(--border-color); }
    .related-posts-static h2 { font-size:1.2rem; margin:0 0 0.75rem; color:#fff; }
    .related-posts-static ul { margin:0; padding-left:1.15rem; }
    .related-posts-static li { margin:0.35rem 0; }
    .product-soft-cta { margin-top:1.5rem; padding:1rem 1.1rem; border:1px solid rgba(0, 175, 100,0.35); border-radius:10px; background:rgba(0, 175, 100,0.08); }
    .product-soft-cta p { margin:0; color:var(--text-gray); line-height:1.55; }
    .blog-engagement { margin-top:2.5rem; padding-top:1.5rem; border-top:1px solid var(--border-color); }
    .like-section { display:flex; align-items:center; gap:1rem; margin-bottom:1.5rem; flex-wrap:wrap; }
    .like-section .like-count { color:var(--text-gray); font-size:1rem; }
    .btn-like { display:inline-flex; align-items:center; gap:0.5rem; padding:0.5rem 1rem; background:rgba(255,255,255,0.05); border:1px solid var(--border-color); border-radius:8px; color:#fff; cursor:pointer; font-size:0.95rem; transition:all 0.2s; }
    .btn-like:hover { background:rgba(0, 175, 100,0.2); border-color:var(--primary-green); }
    .btn-like.liked { background:rgba(0, 175, 100,0.25); border-color:var(--primary-green); color:var(--primary-green); }
    .comments-title { font-size:1.35rem; margin-bottom:1rem; color:#fff; }
    .comment-form { display:flex; flex-direction:column; gap:0.85rem; margin-bottom:1.5rem; }
    .comment-form input, .comment-form textarea { padding:0.75rem 1rem; background:rgba(255,255,255,0.05); border:1px solid var(--border-color); border-radius:8px; color:#fff; font-size:1rem; font-family:inherit; }
    .comment-form textarea { min-height:100px; resize:vertical; }
    .comment-form input:focus, .comment-form textarea:focus { outline:none; border-color:var(--primary-green); }
    .comment-form .btn-submit { align-self:flex-start; padding:0.55rem 1.2rem; background:var(--primary-green); color:#f4faf7; border:none; border-radius:8px; font-weight:600; cursor:pointer; }
    .comment-form .btn-submit:hover { background:var(--primary-green-dark); }
    .comment-form .btn-submit:focus-visible { outline:2px solid var(--primary-green); outline-offset:2px; }
    .comment-form .btn-submit:disabled { opacity:0.5; cursor:not-allowed; }
    .comment-form .comment-error { color:#ff6b6b; font-size:0.9rem; margin:0; }
    .comment-form .comment-success-msg { color:var(--primary-green); font-size:0.95rem; display:none; margin:0; }
    .comments-list { display:flex; flex-direction:column; gap:1rem; }
    .article-footer { margin-top:2.5rem; padding-top:1.25rem; border-top:1px solid var(--border-color); color:var(--text-gray); font-size:0.8rem; text-align:center; }
    .article-footer p { margin:0; }
    .comment-item { padding:1rem; background:var(--bg-card); border:1px solid var(--border-color); border-radius:8px; }
    .comment-item .comment-author { font-weight:600; color:var(--primary-green); margin-bottom:0.35rem; }
    .comment-item .comment-date { font-size:0.8rem; color:var(--text-gray); margin-bottom:0.5rem; }
    .comment-item .comment-body { color:#e0e0e0; line-height:1.5; }
    ${PREFERRED_SOURCES_CSS}
    ${adsStyles}
  </style>
</head>
<body data-blog-slug="${escapeHtml(slug)}">
  <nav class="nav" aria-label="Breadcrumb"><a href="/">Home</a> · <a href="/blog/">Blog</a></nav>
  <article class="prose" itemscope itemtype="https://schema.org/BlogPosting">
    <h1 itemprop="headline">${escapeHtml(title)}</h1>
    ${updated ? '<p><time datetime="' + updated + '">' + (pageLang === 'de' ? 'Aktualisiert am ' : 'Updated ') + updated.slice(0, 10) + '</time></p>' : ''}
    ${featuredBlock}
    ${addLazyAttributesToBodyHtml(bodyHtml)}
    ${endAdHtml || ''}
    ${softCtaHtml || ''}
    ${relatedPostsHtml || ''}
    <div class="post-more-section" id="post-more-section">
      <nav class="post-nav-row" id="post-nav-row" style="display:none" aria-label="Adjacent articles">
        <div id="post-nav-prev-slot"></div>
        <div id="post-nav-next-slot"></div>
      </nav>
      <details class="related-posts-details" id="related-posts-details">
        <summary>More from the blog</summary>
        <div class="related-posts-wrap" id="related-posts-wrap">
          <div class="related-posts-grid" id="related-posts-grid" role="list"></div>
        </div>
      </details>
    </div>
    <div class="blog-engagement" id="blog-engagement">
      ${PREFERRED_SOURCES_ENGAGEMENT_HTML}
      <div class="like-section">
        <span class="like-count" id="like-count">0 likes</span>
        <button type="button" class="btn-like" id="btn-like" aria-label="Like this post">
          <i class="fa-regular fa-heart" id="like-icon"></i>
          <span id="like-text">Like</span>
        </button>
      </div>
      <h2 class="comments-title">Comments</h2>
      <form class="comment-form" id="comment-form">
        <input type="text" id="comment-name" placeholder="Your name" required maxlength="100" aria-label="Your name" autocomplete="name">
        <textarea id="comment-content" placeholder="Write a comment..." required maxlength="2000" aria-label="Your comment"></textarea>
        <p class="comment-error" id="comment-error" style="display:none;"></p>
        <p class="comment-success-msg" id="comment-success-msg" style="display:none;"></p>
        <button type="submit" class="btn-submit">Post comment</button>
      </form>
      <div class="comments-list" id="comments-list">
        <p class="loading" id="comments-loading" style="color:var(--text-gray);"><i class="fa-solid fa-spinner fa-spin"></i> Loading comments...</p>
      </div>
    </div>
  </article>
  ${buildArticleFooterHtml()}
  <script type="application/ld+json">${articleJsonLd({
    title,
    description,
    canonical,
    imageUrl: ogImage,
    author,
    publishedTime,
    modifiedTime,
    lang: pageLang,
  })}</script>
  <script src="../../assets/blog-article-client.js" defer></script>
  ${adsScript}
</body>
</html>`
}

function rewriteRelativeImageSrcsToPublicStorage(html) {
  if (!html || typeof html !== 'string') return ''
  return html.replace(/\bsrc\s*=\s*(["'])(\/?make-080ebf84-blog-images\/[^"']+)\1/gi, (_m, q, p) => {
    const objectPath = String(p || '').replace(/^\/+/, '').replace(/^make-080ebf84-blog-images\/?/, '')
    return `src=${q}${escapeHtml(BLOG_IMAGES_PUBLIC_BASE + '/' + objectPath)}${q}`
  })
}

function injectContextualLinksIntoBodyHtml({ bodyHtml, relatedPosts, maxLinks = 4 }) {
  if (!bodyHtml || typeof bodyHtml !== 'string') return ''
  const GENERIC = new Set([
    'skischuhe',
    'skigebiete',
    'skiverleih',
    'skifahren',
    'kinderski',
    'ausrüstung',
    'ski',
    'besten',
    'nähe',
    'welche',
    'größe',
  ])
  const candidates = (relatedPosts || [])
    .filter((p) => p && p.slug && p.title)
    .slice(0, 8)
    .map((p) => {
      const title = String(p.title || '').trim()
      // Only multi-word / distinctive phrases — never single generic tokens.
      // Single-word matches corrupt span-wrapped CMS HTML and can rewrite href text.
      const phrases = [title]
        .concat(
          title
            .split(/[:–—|]/)
            .map((s) => s.trim())
            .filter((s) => s.split(/\s+/).length >= 2 && s.length >= 12 && s.length <= 64),
        )
      const uniq = []
      const seen = new Set()
      for (const ph of phrases) {
        const key = ph.toLowerCase()
        if (seen.has(key)) continue
        if (GENERIC.has(key)) continue
        if (ph.split(/\s+/).length < 2 && ph.length < 16) continue
        seen.add(key)
        uniq.push(ph)
      }
      return { slug: p.slug, phrases: uniq }
    })
    .filter((c) => c.phrases.length > 0)
  if (candidates.length === 0) return bodyHtml

  const parts = bodyHtml.split(/(<[^>]+>)/g)
  const out = []
  let anchorDepth = 0
  let injected = 0

  for (const part of parts) {
    if (part.startsWith('<')) {
      if (/^<a\b/i.test(part)) anchorDepth++
      else if (/^<\/a\s*>/i.test(part)) anchorDepth = Math.max(0, anchorDepth - 1)
      out.push(part)
      continue
    }
    if (anchorDepth > 0 || injected >= maxLinks || /</.test(part)) {
      out.push(part)
      continue
    }
    let seg = part
    let changedThisSeg = false
    for (const p of candidates) {
      if (injected >= maxLinks || changedThisSeg) break
      const href = blogRelPath(p.slug)
      for (const phrase of p.phrases) {
        if (injected >= maxLinks || changedThisSeg) break
        if (!phrase || phrase.length < 12) continue
        const re = new RegExp(`(^|[^\\wÄÖÜäöüß])(${escapeRegExp(phrase)})(?![\\wÄÖÜäöüß])`, 'i')
        if (!re.test(seg)) continue
        seg = seg.replace(re, (_full, before, matched) => {
          injected++
          changedThisSeg = true
          return `${before}<a href="${escapeHtml(href)}" class="contextual-link">${escapeHtml(matched)}</a>`
        })
        break
      }
    }
    out.push(seg)
  }
  return out.join('')
}

function escapeRegExp(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function main() {
  assertProposalBundleComplete()
  if (!ANON_KEY) {
    console.error('Set SUPABASE_ANON_KEY (Skister anon JWT).')
    process.exit(1)
  }

  const siteSeo = await fetchSiteSeoSafe()
  const base = (siteSeo.canonicalBase || siteSeo.siteUrl || SITE_URL).replace(/\/$/, '')

  const listRes = await fetchJson(`${EDGE}/blog/posts?forWebsite=1`)
  const posts = listRes.posts || []
  const visiblePosts = posts.filter((p) => p && p.slug && p.showOnWebsite !== false && !p.archived)
  const byNewest = visiblePosts
    .slice()
    .sort((a, b) => new Date(b.publishedTime) - new Date(a.publishedTime))

  const blogDir = path.join(OUT, 'blog')
  fs.mkdirSync(blogDir, { recursive: true })

  // Sitemap policy (SeaDays-aligned): only canonical URLs (no /index.html, no dynamic blog.html, no .html stubs)
  const sitemapUrls = [`${base}/`, `${base}/blog/`, ...getStaticLegalSitemapUrls(base)]
  const impressumFooterLink = getImpressumFooterLinkHtml('../')

  const updates = new Map()

  for (const summary of posts) {
    const slug = summary.slug
    if (!slug || typeof slug !== 'string') continue

    const detail = await fetchJson(`${EDGE}/blog/posts/${encodeURIComponent(slug)}`)
    const p = detail.post || summary
    if (p.showOnWebsite === false || p.archived) continue

    let seo = {}
    try {
      const seoRes = await fetchJson(`${EDGE}/blog/posts/${encodeURIComponent(slug)}/seo`)
      seo = seoRes.seo || {}
    } catch {
      seo = {}
    }

    const canonical = (
      seo.canonicalUrl && String(seo.canonicalUrl).trim()
    ) || `${base}/blog/${encodeURIComponent(slug)}/`

    let title = seo.metaTitle || p.metaTitle || p.title || slug
    let description =
      seo.metaDescription ||
      p.metaDescription ||
      stripHtml(p.content).slice(0, 160) ||
      title
    const ogImage = String(seo.ogImage || p.featuredImage || siteSeo.ogImage || '').trim()
    const author = seo.articleAuthor || p.author || siteSeo.articleAuthor || 'Skister'
    const publishedTime = seo.articlePublishedTime || p.publishedTime || ''
    const options = publishing.read(p.content || '')
    if (options.updated) updates.set(slug, options.updated)
    const modifiedTime =
      options.updated ||
      seo.articleModifiedTime ||
      p.updatedAt ||
      p.modifiedTime ||
      p.updated_at ||
      publishedTime ||
      ''
    const robots = seo.robots || p.robots || siteSeo.robots || 'index,follow'
    const maxImagePreview = seo.maxImagePreview || p.maxImagePreview || siteSeo.maxImagePreview || 'large'
    const siteName = p.ogSiteName || siteSeo.ogSiteName || 'Skister'

    const slugDir = path.join(blogDir, slug)
    fs.mkdirSync(slugDir, { recursive: true })

    let processedBodyHtml = extractImages(rewriteRelativeImageSrcsToPublicStorage(options.html), slugDir, title)
    processedBodyHtml = publishing.renderMaps(processedBodyHtml)

    const related = pickRelatedPosts({
      current: { slug, title, metaDescription: description },
      pool: byNewest,
      limit: 6,
    })
    processedBodyHtml = normalizeBlogTablesInHtml(processedBodyHtml)
    processedBodyHtml = normalizeBlogBodyHeadingsInHtml(processedBodyHtml, title)
    processedBodyHtml = applyBlogImageAltAttributes(processedBodyHtml)
    const resolvedSeo = resolvePostSeoMeta({
      slug,
      title,
      description,
      bodyHtml: processedBodyHtml,
    })
    title = resolvedSeo.metaTitle
    description = resolvedSeo.metaDescription
    processedBodyHtml = injectContextualLinksIntoBodyHtml({
      bodyHtml: processedBodyHtml,
      relatedPosts: related,
      maxLinks: 4,
    })
    processedBodyHtml = injectInContentAds({
      bodyHtml: processedBodyHtml,
      config: ADS_CONFIG,
    })

    const pageLang = detectContentLang({ title, description, bodyHtml: processedBodyHtml })
    const topic = topicKeyFromPost({ slug, title, metaDescription: description })
    const relatedPostsHtml = buildStaticRelatedHtml(related)
    const softCtaHtml = buildSoftProductCtaHtml({ topic })
    const endAdHtml =
      countWordsFromHtml(processedBodyHtml) >= (ADS_CONFIG.placement?.minWordsForEndAd || 800)
        ? buildEndOfArticleAdHtml(ADS_CONFIG)
        : ''

    let page = buildArticlePage({
      title,
      description,
      canonical,
      robots,
      ogImage,
      siteName,
      author,
      publishedTime,
      modifiedTime,
      maxImagePreview,
      hero: options.hero,
      updated: options.updated,
      featuredImage: p.featuredImage,
      bodyHtml: processedBodyHtml,
      slug,
      lang: pageLang,
      relatedPostsHtml,
      softCtaHtml,
      endAdHtml,
    })
    if (isManagedSlug(slug)) {
      page = applyCmsProposalsToArticleHtml(slug, page)
    }
    fs.writeFileSync(path.join(slugDir, 'index.html'), page, 'utf8')

    const redirectTarget = `/blog/${encodeURIComponent(slug)}/`
    const redirectHtml = `<!DOCTYPE html><html lang="${escapeHtml(pageLang)}"><head><meta charset="UTF-8">` +
      `<meta name="robots" content="noindex,follow">` +
      `<link rel="canonical" href="${escapeHtml(canonical)}">` +
      `<meta http-equiv="refresh" content="0;url=${escapeHtml(redirectTarget)}">` +
      `<title>Redirect</title></head><body>` +
      `<script>window.location.replace("${redirectTarget.replace(/"/g, '\\"')}");</script>` +
      `<p>Redirecting to <a href="${escapeHtml(redirectTarget)}">article</a>...</p></body></html>`
    fs.writeFileSync(path.join(blogDir, `${slug}.html`), redirectHtml, 'utf8')

    sitemapUrls.push(canonical)
  }

  const displayTime = p => updates.get(p.slug) || p.publishedTime
  byNewest.sort((a, b) => (Date.parse(displayTime(b)) || 0) - (Date.parse(displayTime(a)) || 0))
  const featuredSlugs = toArrayFromSlugs(
    siteSeo.blogFeaturedSlugs || siteSeo.featuredBlogSlugs || siteSeo.featuredSlugs,
  )
  const featured = featuredSlugs.length
    ? featuredSlugs
        .map((slug) => visiblePosts.find((p) => p.slug === slug))
        .filter(Boolean)
    : []

  const nonFeaturedNewest = byNewest.filter((p) => !featuredSlugs.includes(p.slug))
  const featuredFallback = featured.length ? featured : nonFeaturedNewest.slice(0, 4)

  const indexLinks = posts
    .filter((p) => p && p.slug && p.showOnWebsite !== false && !p.archived)
    .map((p) => {
      const u = blogCanonicalUrl({ base, slug: p.slug })
      return `<li><a href="${escapeHtml(u)}">${escapeHtml(p.title || p.slug)}</a></li>`
    })
    .join('\n')

  const blogIndexTitle = siteSeo.blogIndexTitle || siteSeo.blogMetaTitle || 'Skister Blog'
  const blogIndexDescription =
    siteSeo.blogIndexDescription ||
    siteSeo.blogMetaDescription ||
    'Guides, tips, and updates from the Skister team.'
  const blogIndexCanonical = `${base}/blog/`
  const blogIndexOgImage =
    String(siteSeo.blogOgImage || siteSeo.ogImage || '').trim() || defaultOgImageUrl()
  const blogIndexSiteName = siteSeo.ogSiteName || 'Skister'

  const topicPills = [
    { key: '__all__', label: 'All' },
    { key: 'beginners', label: 'Beginners' },
    { key: 'kids', label: 'Kids' },
    { key: 'gear', label: 'Gear' },
    { key: 'costs', label: 'Costs' },
    { key: 'rentals', label: 'Rentals' },
    { key: 'trips', label: 'Trips' },
  ]

  function buildCardHtml(p) {
    const title = String(p.title || p.slug || '').trim()
    const excerptRaw = String(p.metaDescription || '').trim() || stripHtml(p.content || '').slice(0, 180)
    const excerpt = excerptRaw.length > 180 ? excerptRaw.slice(0, 177).trim() + '...' : excerptRaw
    const publishedIso = displayTime(p) ? new Date(displayTime(p)).toISOString() : ''
    const publishedShort = publishedIso ? publishedIso.slice(0, 10) : ''
    const author = String(p.author || 'Skister Team')
    const slug = p.slug
    const href = blogRelPath(slug)
    const img = String(p.featuredImage || '').trim()
    const textBlob = escapeHtml(normalizeText(`${title} ${excerpt}`))
    return `
      <article class="article-card" data-title="${escapeHtml(title)}" data-search="${textBlob}" data-slug="${escapeHtml(slug)}">
        <a class="article-card-link" href="${escapeHtml(href)}" aria-label="${escapeHtml(title)}">
          <div class="article-card-media">
            ${
              img
                ? `<img src="${escapeHtml(img)}" alt="${escapeHtml(title)}" loading="lazy" decoding="async" onerror="this.onerror=null;this.style.display='none'">`
                : `<div class="article-card-media-placeholder" aria-hidden="true">No image</div>`
            }
          </div>
          <div class="article-card-body">
            <div class="article-card-meta">
              <time datetime="${escapeHtml(publishedIso)}">${updates.has(slug) ? 'Updated ' : ''}${escapeHtml(publishedShort || '')}</time>
              <span class="dot" aria-hidden="true">·</span>
              <span>${escapeHtml(author)}</span>
            </div>
            <h2 class="article-card-title">${escapeHtml(title)}</h2>
            <p class="article-card-excerpt">${escapeHtml(excerpt)}</p>
            <p class="article-card-cta">Read →</p>
          </div>
        </a>
      </article>
    `.trim()
  }

  const featuredRowHtml = featuredFallback
    .map((p) => {
      const title = String(p.title || p.slug || '').trim()
      const slug = p.slug
      const href = blogRelPath(slug)
      const img = String(p.featuredImage || '').trim()
      return `
        <a class="featured-card" href="${escapeHtml(href)}" aria-label="${escapeHtml(title)}">
          <div class="featured-card-media">
            ${
              img
                ? `<img src="${escapeHtml(img)}" alt="${escapeHtml(title)}" loading="eager" decoding="async" fetchpriority="high" onerror="this.onerror=null;this.style.display='none'">`
                : `<div class="featured-card-media-placeholder" aria-hidden="true">No image</div>`
            }
          </div>
          <div class="featured-card-body">
            <p class="featured-card-title">${escapeHtml(title)}</p>
          </div>
        </a>
      `.trim()
    })
    .join('\n')

  const allCardsHtml = byNewest.map(buildCardHtml).join('\n')

  const blogIndex = `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${adsenseAccountMetaTag(ADS_CONFIG)}
  <script src="/scripts/site-canonical.js"></script>
  <title>${escapeHtml(blogIndexTitle)}</title>
  <meta name="description" content="${escapeHtml(blogIndexDescription)}">
  <meta name="robots" content="index, follow">
  <link rel="canonical" href="${escapeHtml(blogIndexCanonical)}">
  <meta property="og:type" content="website">
  <meta property="og:locale" content="de_DE">
  <meta property="og:title" content="${escapeHtml(blogIndexTitle)}">
  <meta property="og:description" content="${escapeHtml(blogIndexDescription)}">
  <meta property="og:url" content="${escapeHtml(blogIndexCanonical)}">
  ${blogIndexOgImage ? `<meta property="og:image" content="${escapeHtml(blogIndexOgImage)}">` : ''}
  <meta property="og:site_name" content="${escapeHtml(blogIndexSiteName)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(blogIndexTitle)}">
  <meta name="twitter:description" content="${escapeHtml(blogIndexDescription)}">
  ${blogIndexOgImage ? `<meta name="twitter:image" content="${escapeHtml(blogIndexOgImage)}">` : ''}
  <link rel="icon" type="image/png" href="../assets/favicon.png?v=${FAVICON_V}">
  <link rel="apple-touch-icon" href="../apple-touch-icon.png?v=${FAVICON_V}">
  <script type="application/ld+json">${blogIndexJsonLd({
    title: blogIndexTitle,
    description: blogIndexDescription,
    canonical: blogIndexCanonical,
    posts: byNewest,
  })}</script>
  <style>
    :root { --bg:#0a0a0a; --panel:rgba(255,255,255,0.03); --border:rgba(255,255,255,0.1); --text:#fff; --muted:#b0b0b0; --accent:#00AF64; --accent-light:#61C58E; }
    * { box-sizing:border-box; }
    body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background:var(--bg); color:var(--text); margin:0; }
    a { color:inherit; }
    .wrap { max-width: 1180px; margin: 0 auto; padding: 0 1.25rem 4rem; }
    .topnav { position: sticky; top: 0; z-index: 100; display:flex; align-items:center; justify-content:space-between; gap:1rem; padding: 1rem 0; margin-bottom: 0.5rem; background: rgba(10,10,10,0.92); backdrop-filter: blur(12px); border-bottom: 1px solid var(--border); }
    .topnav nav { display:flex; gap:1.25rem; align-items:center; }
    .topnav nav a { text-decoration:none; color:var(--muted); font-size: 0.95rem; transition: color 0.2s; }
    .topnav nav a:hover, .topnav nav a[aria-current="page"] { color:var(--text); }
    .brand { display:flex; align-items:center; text-decoration:none; }
    .logo-image { height: 2rem; width: auto; display: block; }
    .hero { padding: 1.5rem 0 1rem; }
    .hero h1 { margin:0 0 0.5rem; font-size:2.35rem; letter-spacing:-0.02em; background: linear-gradient(135deg, var(--accent), var(--accent-light)); -webkit-background-clip: text; -webkit-text-fill-color: transparent; background-clip: text; }
    .hero p { margin:0; color:var(--muted); max-width: 62ch; line-height: 1.65; font-size: 1.05rem; }
    .download-banner { margin-top: 1.25rem; padding: 1rem 1.15rem; border: 1px solid rgba(0, 175, 100,0.35); border-radius: 14px; background: linear-gradient(135deg, rgba(0, 175, 100,0.14), rgba(0, 175, 100,0.06)); display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap: 0.85rem 1.25rem; }
    .download-banner-copy { display:flex; align-items:center; gap: 0.85rem; min-width: 0; }
    .download-banner-icon { width: 44px; height: 44px; border-radius: 10px; flex-shrink: 0; object-fit: cover; border: 1px solid rgba(255,255,255,0.12); }
    .download-banner-text h2 { margin: 0 0 0.15rem; font-size: 1rem; font-weight: 700; }
    .download-banner-text p { margin: 0; color: var(--muted); font-size: 0.92rem; line-height: 1.45; }
    .download-banner-btn { display:inline-flex; align-items:center; gap: 0.4rem; padding: 0.65rem 1.1rem; border-radius: 999px; background: var(--accent); color: #fff; text-decoration:none; font-weight: 700; font-size: 0.92rem; white-space: nowrap; transition: background 0.2s, transform 0.2s; }
    .download-banner-btn:hover { background: var(--accent-light); transform: translateY(-1px); }
    .featured { margin-top: 1.75rem; padding: 1.25rem; border: 1px solid var(--border); border-radius: 16px; background: var(--panel); }
    .featured h2 { margin:0 0 1rem; font-size: 1.1rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; }
    .featured-row { display:grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0.75rem; }
    @media (max-width: 900px) { .featured-row { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .featured-card { text-decoration:none; border:1px solid var(--border); border-radius: 12px; overflow:hidden; background: rgba(255,255,255,0.02); transition: transform 0.18s ease, border-color 0.18s ease; display:flex; flex-direction:column; min-height: 170px; }
    .featured-card:hover { transform: translateY(-2px); border-color: rgba(0, 175, 100,0.5); }
    .featured-card-media { width:100%; aspect-ratio: 16 / 10; background:#111; overflow:hidden; display:flex; align-items:center; justify-content:center; }
    .featured-card-media img { width:100%; height:100%; object-fit:cover; display:block; }
    .featured-card-media-placeholder { color: var(--muted); font-size: 0.85rem; }
    .featured-card-body { padding: 0.75rem 0.85rem 0.9rem; }
    .featured-card-title { margin:0; font-size: 0.95rem; font-weight: 650; line-height: 1.35; display:-webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow:hidden; }
    .tools { margin-top: 1.25rem; display:flex; flex-wrap:wrap; gap: 0.75rem; align-items:center; }
    .search { flex: 1; min-width: 220px; display:flex; gap: 0.5rem; align-items:center; }
    .search input { width: 100%; padding: 0.75rem 0.9rem; border-radius: 12px; border: 1px solid var(--border); background: rgba(255,255,255,0.04); color: var(--text); font-size: 1rem; }
    .search input:focus { outline: none; border-color: rgba(0, 175, 100,0.55); }
    .pill-row { display:flex; flex-wrap:wrap; gap: 0.5rem; }
    .pill-row button { padding: 0.55rem 0.7rem; border-radius: 999px; border: 1px solid var(--border); background: rgba(255,255,255,0.03); color: var(--muted); cursor:pointer; font-weight: 600; font-size: 0.9rem; transition: background 0.2s, border-color 0.2s, color 0.2s; }
    .pill-row button:hover { color: var(--text); border-color: rgba(255,255,255,0.18); }
    .pill-row button[aria-pressed="true"] { background: rgba(0, 175, 100,0.18); border-color: rgba(0, 175, 100,0.45); color: var(--text); }
    .results-hint { margin-top: 0.75rem; color: var(--muted); font-size: 0.95rem; }
    .grid { margin-top: 1.25rem; display:grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 1.25rem; }
    .article-card { border: 1px solid var(--border); border-radius: 16px; overflow:hidden; background: rgba(255,255,255,0.02); transition: transform 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease; height: 100%; }
    .article-card:hover { transform: translateY(-3px); border-color: rgba(0, 175, 100,0.45); box-shadow: 0 12px 32px rgba(0, 175, 100,0.12); }
    .article-card-link { text-decoration:none; display:flex; flex-direction:column; height: 100%; color: inherit; }
    .article-card-media { width: 100%; aspect-ratio: 16 / 10; background:#111; overflow:hidden; display:flex; align-items:center; justify-content:center; flex-shrink: 0; }
    .article-card-media img { width:100%; height:100%; object-fit:cover; display:block; transition: transform 0.35s ease; }
    .article-card:hover .article-card-media img { transform: scale(1.03); }
    .article-card-media-placeholder { color: var(--muted); font-size: 0.85rem; padding: 1rem; min-height: 180px; display:flex; align-items:center; justify-content:center; width: 100%; }
    .article-card-body { padding: 1rem 1.05rem 1.15rem; display:flex; flex-direction:column; flex: 1; }
    .article-card-meta { color: var(--muted); font-size: 0.85rem; display:flex; gap:0.5rem; align-items:center; margin-bottom: 0.4rem; flex-wrap: wrap; }
    .dot { opacity: 0.7; }
    .article-card-title { margin: 0; font-size: 1.05rem; line-height: 1.35; letter-spacing:-0.01em; display:-webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow:hidden; }
    .article-card-excerpt { margin: 0.45rem 0 0.85rem; color: var(--muted); line-height: 1.55; font-size: 0.95rem; display:-webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow:hidden; flex: 1; }
    .article-card-cta { margin: 0; margin-top: auto; color: var(--accent); font-weight: 700; font-size: 0.95rem; }
    .blog-footer { margin-top: 3rem; padding-top: 1.5rem; border-top: 1px solid var(--border); color: var(--muted); font-size: 0.9rem; display:flex; flex-wrap:wrap; gap: 0.75rem 1.5rem; justify-content: space-between; align-items:center; }
    .blog-footer a { color: var(--muted); text-decoration:none; }
    .blog-footer a:hover { color: var(--text); }
    .blog-footer-links { display:flex; flex-wrap:wrap; gap: 1rem; }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="topnav">
      <a class="brand" href="../index.html" aria-label="Skister home">
        <img
          src="/assets/skister-logo-white.png"
          alt="Skister"
          class="logo-image"
          width="1287"
          height="337"
        >
      </a>
      <nav>
        <a href="../index.html">Home</a>
        <a href="../index.html#download">Download</a>
        <a href="/blog/" aria-current="page">Blog</a>
      </nav>
    </header>

    <section class="hero">
      <h1>${escapeHtml(blogIndexTitle)}</h1>
      <p>${escapeHtml(blogIndexDescription)}</p>
    </section>

    <aside class="download-banner" aria-label="Download Skister">
      <div class="download-banner-copy">
        <img class="download-banner-icon" src="../assets/skister-app-icon.png" alt="" width="44" height="44">
        <div class="download-banner-text">
          <h2>Share ski gear with your trusted network</h2>
          <p>Get Skister on iOS, Android, or the web — free, local, and family-friendly.</p>
        </div>
      </div>
      <a class="download-banner-btn" href="../index.html#download">Get the app →</a>
    </aside>

    <section class="featured" aria-label="Featured posts">
      <h2>Featured</h2>
      <div class="featured-row">
${featuredRowHtml || ''}
      </div>
    </section>

    <section class="tools" aria-label="Search and filter">
      <div class="search">
        <input id="blogSearch" type="search" placeholder="Search articles" autocomplete="off" aria-label="Search articles">
      </div>
      <div class="pill-row" id="topicFilters" aria-label="Topic filters">
        ${topicPills
          .map(
            (t) =>
              `<button type="button" class="topic-pill" data-topic="${escapeHtml(t.key)}" aria-pressed="${
                t.key === '__all__' ? 'true' : 'false'
              }">${escapeHtml(t.label)}</button>`,
          )
          .join('')}
      </div>
    </section>
    <p class="results-hint" id="resultsHint"></p>

    <section class="grid" id="blogGrid" aria-label="All posts">
${allCardsHtml}
    </section>

    <footer class="blog-footer">
      <span>© ${new Date().getFullYear()} Skister</span>
      <div class="blog-footer-links">
        <a href="../index.html">Home</a>
        <a href="../index.html#download">Download</a>
        <a href="../privacy.html">Privacy</a>
        <a href="../terms.html">Terms</a>
        ${impressumFooterLink}
      </div>
      <span class="blog-footer-credit">${DEVELOPER_CREDIT_HTML}</span>
    </footer>
  </div>

  <script>
  (function(){
    var grid = document.getElementById('blogGrid')
    var search = document.getElementById('blogSearch')
    var hint = document.getElementById('resultsHint')
    var filters = document.getElementById('topicFilters')
    if(!grid || !search || !filters) return

    var cards = Array.prototype.slice.call(grid.querySelectorAll('.article-card'))
    var activeTopic = '__all__'
    var topicRules = {
      __all__: [],
      beginners: ['learn', 'beginner', 'start', 'first time', 'basics', 'anfänger', 'lernen'],
      kids: ['kid', 'kids', 'child', 'children', 'family', 'kind', 'kinder', 'eltern'],
      gear: ['gear', 'equipment', 'skischuhe', 'ski', 'ausrüstung', 'checklist', 'pack'],
      costs: ['cost', 'price', 'budget', 'kosten', 'preise', 'spar'],
      rentals: ['rental', 'rent', 'verleih', 'mieten', 'leihen'],
      trips: ['trip', 'urlaub', 'resort', 'allgäu', 'region', 'deutschland', 'klassenfahrt']
    }
    function setPressed(active){
      Array.prototype.slice.call(filters.querySelectorAll('button.topic-pill')).forEach(function(b){
        b.setAttribute('aria-pressed', String(b.getAttribute('data-topic') === active))
      })
    }
    function cardText(card){
      var t = card.getAttribute('data-search') || ''
      return String(t).toLowerCase()
    }
    function matchesTopic(text, topic){
      var rules = topicRules[topic] || []
      if(topic === '__all__' || rules.length === 0) return true
      return rules.some(function(k){ return text.includes(k) })
    }
    function apply(){
      var q = (search.value || '').trim().toLowerCase()
      var visible = 0
      cards.forEach(function(card){
        var text = cardText(card)
        var ok = true
        if(q) ok = ok && text.includes(q)
        ok = ok && matchesTopic(text, activeTopic)
        card.style.display = ok ? '' : 'none'
        if(ok) visible++
      })
      if(hint) hint.textContent = visible ? (visible + ' posts') : 'No matches'
    }
    filters.addEventListener('click', function(e){
      var btn = e.target && e.target.closest && e.target.closest('button[data-topic]')
      if(!btn) return
      activeTopic = btn.getAttribute('data-topic') || '__all__'
      setPressed(activeTopic)
      apply()
    })
    search.addEventListener('input', apply)
    search.addEventListener('keydown', function(e){ if(e.key==='Enter'){ e.preventDefault(); apply() } })
    apply()
  })();
  </script>
</body>
</html>`
  fs.writeFileSync(path.join(blogDir, 'index.html'), blogIndex, 'utf8')

  for (const line of String(siteSeo.sitemapExtraUrls || '')
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter(Boolean)) {
    if (/^https?:\/\//i.test(line)) {
      sitemapUrls.push(line)
    }
  }

  const seen = new Set()
  const deduped = []
  for (const u of sitemapUrls) {
    if (!u || seen.has(u)) continue
    seen.add(u)
    deduped.push(u)
  }

  const today = new Date().toISOString().split('T')[0]
  const urlset = deduped
    .map((loc) => `  <url><loc>${escapeHtml(loc)}</loc><lastmod>${today}</lastmod></url>`)
    .join('\n')
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urlset}
</urlset>
`
  fs.writeFileSync(path.join(OUT, 'sitemap.xml'), sitemap, 'utf8')

  const adminRobotsDisallows = [
    'Disallow: /admin.html',
    'Disallow: /blog-admin.html',
    'Disallow: /landing-admin.html',
    'Disallow: /seo-admin.html',
    'Disallow: /resort-admin.html',
    ...getUnpublishedImpressumRobotsDisallow(),
  ]
  const defaultRobots = [
    'User-agent: *',
    'Allow: /',
    ...adminRobotsDisallows,
    '',
    `Sitemap: ${base}/sitemap.xml`,
    '',
  ].join('\n')
  function mergeAdminRobotsDisallows(robotsTxt) {
    let body = String(robotsTxt || '').trim()
    if (!body) return defaultRobots
    const missing = adminRobotsDisallows.filter((line) => !body.includes(line))
    if (!missing.length) return body + (body.endsWith('\n') ? '' : '\n')
    return body + '\n' + missing.join('\n') + '\n'
  }
  const robotsBody = mergeAdminRobotsDisallows(
    String(siteSeo.robotsTxt || '').trim() ? String(siteSeo.robotsTxt) : '',
  )
  fs.writeFileSync(path.join(OUT, 'robots.txt'), robotsBody, 'utf8')

  console.log('Wrote blog/*, sitemap.xml, robots.txt — posts:', posts.length)
  console.log(
    'Ads live in generated HTML:',
    isAdsLive(ADS_CONFIG)
      ? `yes (${String(ADS_CONFIG.publisherId).slice(0, 10)}…)`
      : 'no (data/ads-config.json disabled or missing publisher/slot IDs)',
  )
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
