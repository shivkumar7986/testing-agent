// Generates in-memory demo PNG/PDF payloads and executes multi-tier file uploads including Dropzone and synthetic drops.
// Edit this file when tuning demo file payload generation, hidden file-input discovery, or file-chooser/dropzone fallbacks.
import { deflateSync } from 'node:zlib'
import type { Locator, Page } from 'playwright'
import type { AgentAction, RecordedLocator } from '@testing-agent/shared'
import {
  EXPLICIT_MODAL_SELECTOR,
  FALLBACK_MODAL_SELECTOR,
  waitForAnimationsSettled,
  type ObservedElement,
} from '../observe'
import { waitForActionSettled, type ActResult } from './dom'

// --- Types ---

/** Input context passed from `act.ts` when executing a resolved upload target. */
export interface UploadActionParams {
  page: Page
  action: Extract<AgentAction, { type: 'upload' }>
  loc: Locator
  elInfo?: ObservedElement
  captured?: RecordedLocator
  label: string
}

// --- File Payload Helpers ---

/** Computes the IEEE 802.3 CRC-32 checksum for a PNG chunk buffer. */
function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  }
  return (c ^ 0xffffffff) >>> 0
}

/** Wraps raw payload bytes into a length-prefixed, CRC-checked PNG chunk. */
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crc])
}

/** Generates a valid solid-blue 24-bit RGB PNG buffer in memory for image upload tests. */
function buildDemoPng(width = 256, height = 256): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rowSize = 1 + width * 3
  const raw = Buffer.alloc(rowSize * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowSize
    raw[rowStart] = 0
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 3
      raw[p] = 59
      raw[p + 1] = 130
      raw[p + 2] = 246
    }
  }
  const idat = deflateSync(raw)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Generates a valid single-page PDF 1.4 buffer in memory for resume/document upload tests. */
function buildDemoPdf(): Buffer {
  const textLines = [
    'QA Demo Resume',
    'Name: Alex Morgan - Senior Software Engineer',
    'Summary: Experienced full-stack developer specializing in TypeScript, Node.js, and automated quality engineering.',
    'Skills: TypeScript, React, Node.js, PostgreSQL, Playwright, REST APIs, CI/CD, Agile Testing.',
    'Experience: Lead Engineer at Demo Tech Solutions (2021 - Present) - Built scalable web applications and QA tooling.',
    'Education: B.S. in Computer Science, State University (2017 - 2021).',
  ]
  const ops = [
    'BT',
    '/F1 12 Tf',
    '50 750 Td',
    '16 TL',
    ...textLines.map((line, i) => `${i === 0 ? '' : 'T* '}(${line.replace(/[()\\]/g, '')}) Tj`),
    'ET',
  ].join('\n')
  const streamBuf = Buffer.from(ops, 'ascii')

  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${streamBuf.length} >>\nstream\n${ops}\nendstream\nendobj\n`,
  ]

  const header = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'
  const chunks: Buffer[] = [Buffer.from(header, 'binary')]
  const offsets: number[] = [0]
  let cursor = chunks[0].length

  for (const obj of objs) {
    offsets.push(cursor)
    const buf = Buffer.from(obj, 'ascii')
    chunks.push(buf)
    cursor += buf.length
  }

  const xrefStart = cursor
  const xrefLines = [
    `xref\n0 ${objs.length + 1}\n`,
    '0000000000 65535 f \n',
    ...offsets.slice(1).map((off) => `${String(off).padStart(10, '0')} 00000 n \n`),
    `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
  ]
  chunks.push(Buffer.from(xrefLines.join(''), 'ascii'))
  return Buffer.concat(chunks)
}

const DEMO_PDF = buildDemoPdf()
let demoImageSeq = 0

// --- Upload Execution ---

/** Uploads a generated demo PDF or PNG via direct file input, filechooser click, Dropzone, or synthetic drag-and-drop. */
export async function executeUploadAction({
  page,
  action,
  loc,
  elInfo,
  captured,
  label,
}: UploadActionParams): Promise<ActResult> {
  const initialPdfHint =
    action.fileKind === 'pdf' ||
    (action.fileKind === undefined &&
      /\b(resume|cv|document|pdf|docx?|attachment|cover\s*letter)\b/i.test(label))
  const uploadMeta = await loc
    .evaluate((el, wantPdf) => {
      const isInputPaneActive = (inp: Element | null): boolean => {
        if (!inp) return false
        let cur: Element | null = inp.parentElement
        while (cur && cur !== document.body && cur !== document.documentElement) {
          const s = window.getComputedStyle(cur)
          if (s.display === 'none' || s.visibility === 'hidden') return false
          cur = cur.parentElement
        }
        return true
      }
      const pickByKind = (candidates: HTMLInputElement[], pdfPreferred: boolean) => {
        const active = candidates.filter(isInputPaneActive)
        if (active.length <= 1) return active[0] || null
        const pdfRe = /pdf|doc|resume|cv/i
        const imgRe = /image|png|jpe?g|webp|avatar|photo|pic|img/i
        const matched = active.find((c) => {
          const meta = `${c.getAttribute('accept') || ''} ${c.name || ''} ${c.id || ''}`
          return pdfPreferred ? pdfRe.test(meta) : imgRe.test(meta) && !pdfRe.test(meta)
        })
        return matched || active[0]
      }

      const tag = el.tagName.toLowerCase()
      const type = ((el as HTMLInputElement).type || '').toLowerCase()
      let fileInput: HTMLInputElement | null =
        tag === 'input' && type === 'file' ? (el as HTMLInputElement) : null

      if (!fileInput) {
        const fileRef = el.getAttribute('data-agent-file-ref') || ''
        if (fileRef) {
          const refInput = document.querySelector(
            `input[type="file"][data-agent-file-id="${CSS.escape(fileRef)}"]`
          ) as HTMLInputElement | null
          if (isInputPaneActive(refInput)) fileInput = refInput
        }
      }
      if (!fileInput) {
        const forAttr =
          el.getAttribute('for') || el.closest('label[for]')?.getAttribute('for') || ''
        if (forAttr) {
          const byId = document.getElementById(forAttr)
          if (
            byId &&
            byId.tagName.toLowerCase() === 'input' &&
            (byId as HTMLInputElement).type === 'file' &&
            isInputPaneActive(byId)
          ) {
            fileInput = byId as HTMLInputElement
          } else {
            const byName = document.querySelector(
              `input[type="file"][name="${CSS.escape(forAttr)}"]`
            ) as HTMLInputElement | null
            if (isInputPaneActive(byName)) fileInput = byName
          }
        }
      }
      if (!fileInput) {
        const container =
          el.closest(
            '.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, .card, .panel, .box, .modal, [role="dialog"], [class*="card" i], [class*="section" i], [class*="upload" i], [class*="resume" i], form, .col, .row, section'
          ) || el.parentElement
        if (container) {
          const allCands = Array.from(
            container.querySelectorAll('input[type="file"]')
          ) as HTMLInputElement[]
          fileInput = pickByKind(allCands, wantPdf)
        }
      }

      const accept = (
        fileInput?.getAttribute('accept') ||
        el.getAttribute('accept') ||
        ''
      ).trim()
      const inputName = (
        fileInput?.getAttribute('name') ||
        el.getAttribute('name') ||
        ''
      ).trim()
      const inputId = (fileInput?.getAttribute('id') || el.getAttribute('id') || '').trim()
      const visibleLabel = (
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        el.textContent ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120)

      return { tag, type, accept, inputName, inputId, visibleLabel }
    }, initialPdfHint)
    .catch(() => ({
      tag: '',
      type: '',
      accept: '',
      inputName: '',
      inputId: '',
      visibleLabel: '',
    }))

  if (
    uploadMeta.tag === 'textarea' ||
    uploadMeta.tag === 'select' ||
    (uploadMeta.tag === 'input' && uploadMeta.type !== 'file')
  ) {
    return {
      stale: false,
      error: `Element "${label}" is a ${uploadMeta.tag} (${uploadMeta.type || 'text'}) field, not a file upload control. Use upload only on role="file" or [file_trigger] elements.`,
      summary: `Upload skipped — "${label}" is not a file input`,
    }
  }

  const acceptCombined = `${uploadMeta.accept} ${elInfo?.constraints?.accept || ''}`.trim()
  const acceptExplicitlyDocOnly =
    /(\.pdf|application\/pdf|\.docx?\b)/i.test(acceptCombined) &&
    !/image\/|\.(png|jpe?g|gif|webp)\b/i.test(acceptCombined)
  const combinedUploadHint = `${label} ${uploadMeta.visibleLabel} ${uploadMeta.inputName} ${uploadMeta.inputId} ${acceptCombined}`
  const isPdf =
    action.fileKind === 'pdf' ||
    acceptExplicitlyDocOnly ||
    (action.fileKind === undefined &&
      /\b(resume|cv|document|pdf|docx?|attachment|cover\s*letter)\b/i.test(
        combinedUploadHint
      ))
  const payload = isPdf
    ? { name: 'demo-resume.pdf', mimeType: 'application/pdf', buffer: DEMO_PDF }
    : {
      name: `demo-avatar-${++demoImageSeq}.png`,
      mimeType: 'image/png',
      buffer: buildDemoPng(1000, 1000),
    }

  if (uploadMeta.tag === 'input' && uploadMeta.type === 'file') {
    await loc.setInputFiles(payload, { timeout: 6000 })
  } else {
    const navHref = await loc
      .evaluate((el) => {
        if (el.matches('input[type="file"]') || el.querySelector('input[type="file"]')) return null
        const anchor = (
          el.tagName.toLowerCase() === 'a'
            ? el
            : el.closest('a') || el.querySelector('a[href]')
        ) as HTMLAnchorElement | null
        if (anchor) {
          const rawHref = (anchor.getAttribute('href') || '').trim()
          if (rawHref && rawHref !== '#' && !rawHref.startsWith('#') && !/^javascript:/i.test(rawHref)) {
            return rawHref
          }
        }
        const onclickHolder = el.hasAttribute('onclick') ? el : el.closest('[onclick]')
        const onclick = onclickHolder?.getAttribute('onclick') || ''
        if (/\b(?:window\.)?location(?:\.href|\.assign|\.replace)?\s*=|window\.open\s*\(/i.test(onclick)) {
          return 'onclick-navigation'
        }
        return null
      })
      .catch(() => null)
    if (navHref) {
      return {
        stale: false,
        error: `Refused upload on navigational link "${label}" (${navHref}) — clicking it navigates away from the form. Upload directly to the active form's <input type="file"> or drag-and-drop zone instead.`,
        summary: `Upload blocked — "${label}" is a navigation link`,
      }
    }

    const countVisibleModals = () =>
      page
        .evaluate(
          ({ explicitSel, fallbackSel }) => {
            const isVisModal = (m: Element) => {
              if (m.getAttribute('aria-hidden') === 'true') return false
              const s = window.getComputedStyle(m)
              if (
                s.display === 'none' ||
                s.visibility === 'hidden' ||
                parseFloat(s.opacity || '1') <= 0.05
              ) {
                return false
              }
              const r = m.getBoundingClientRect()
              return r.width > 120 && r.height > 80 && r.bottom > 0 && r.top < window.innerHeight
            }
            const all = Array.from(
              document.querySelectorAll(`${explicitSel}, ${fallbackSel}`)
            ).filter(isVisModal)
            return all.filter((m) => !all.some((other) => other !== m && other.contains(m))).length
          },
          { explicitSel: EXPLICIT_MODAL_SELECTOR, fallbackSel: FALLBACK_MODAL_SELECTOR }
        )
        .catch(() => 0)

    const preModalCount = await countVisibleModals()
    const preUploadPath = (() => { try { return new URL(page.url()).pathname } catch { return '' } })()
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 2500 }).catch(() => null)
    await loc.click({ timeout: 4000 }).catch(() => { })
    const chooser = await chooserPromise
    if (chooser) {
      await chooser.setFiles(payload)
    } else {
      const postUploadPath = (() => { try { return new URL(page.url()).pathname } catch { return '' } })()
      if (preUploadPath && postUploadPath && postUploadPath !== preUploadPath) {
        await page.goBack({ waitUntil: 'domcontentloaded', timeout: 4000 }).catch(() => { })
        await waitForAnimationsSettled(page, 600)
        return {
          stale: false,
          error: `Clicking "${label}" navigated away to ${postUploadPath} instead of opening a file chooser (returned to ${preUploadPath}). Do NOT use "${label}" for uploads; use the active form's actual file input or drag-and-drop zone instead.`,
          summary: `Upload blocked — "${label}" navigated away to ${postUploadPath}`,
        }
      }
      await waitForAnimationsSettled(page, 600)
      const postModalCount = await countVisibleModals()
      if (postModalCount > preModalCount) {
        return {
          stale: false,
          locator: captured,
          framePath: elInfo?.framePath,
          alreadySettled: true,
          summary: `Opened upload dialog via "${label}"`,
        }
      }

      let uploadedViaFallback = false

      // 1. Direct stamped link from observe.ts (`data-agent-file-ref` -> `data-agent-file-id`)
      const fileRef = await loc.getAttribute('data-agent-file-ref').catch(() => null)
      if (fileRef) {
        const linkedInput = page.locator(`input[type="file"][data-agent-file-id="${fileRef}"]`).first()
        if ((await linkedInput.count().catch(() => 0)) > 0) {
          const linkedPaneActive = await linkedInput
            .evaluate((inp) => {
              let cur: Element | null = inp.parentElement
              while (cur && cur !== document.body && cur !== document.documentElement) {
                const s = window.getComputedStyle(cur)
                if (s.display === 'none' || s.visibility === 'hidden') return false
                cur = cur.parentElement
              }
              return true
            })
            .catch(() => false)
          if (linkedPaneActive) {
            await linkedInput.setInputFiles(payload, { timeout: 6000 })
            uploadedViaFallback = true
          }
        }
      }

      // 2. Fallback: look for a direct <input type="file"> via `for` or enclosing container (active wizard pane only)
      if (!uploadedViaFallback) {
        const containerFileSelector = await loc
          .evaluate((el, preferPdf) => {
            const isInputPaneActive = (node: Element | null): boolean => {
              if (!node) return false
              let cur: Element | null = node.parentElement
              while (cur && cur !== document.body && cur !== document.documentElement) {
                const s = window.getComputedStyle(cur)
                if (s.display === 'none' || s.visibility === 'hidden') return false
                cur = cur.parentElement
              }
              return true
            }

            let inp: HTMLInputElement | null = null
            const forAttr =
              el.getAttribute('for') || el.closest('label[for]')?.getAttribute('for') || ''
            if (forAttr) {
              const byId = document.getElementById(forAttr)
              if (
                byId &&
                byId.tagName.toLowerCase() === 'input' &&
                (byId as HTMLInputElement).type === 'file' &&
                isInputPaneActive(byId)
              ) {
                inp = byId as HTMLInputElement
              } else {
                const byName = document.querySelector(
                  `input[type="file"][name="${CSS.escape(forAttr)}"]`
                ) as HTMLInputElement | null
                if (isInputPaneActive(byName)) inp = byName
              }
            }
            if (!inp) {
              const container =
                el.closest(
                  '.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, .card, .panel, .box, .modal, [role="dialog"], [class*="card" i], [class*="section" i], [class*="upload" i], [class*="resume" i], form, .col, .row, section'
                ) || el.parentElement
              if (container) {
                const candidates = (
                  Array.from(container.querySelectorAll('input[type="file"]')) as HTMLInputElement[]
                ).filter(isInputPaneActive)
                const hintKey = (
                  forAttr ||
                  el.getAttribute('data-target') ||
                  el.getAttribute('aria-controls') ||
                  el.getAttribute('name') ||
                  el.getAttribute('id') ||
                  ''
                )
                  .replace(/^#/, '')
                  .trim()
                  .toLowerCase()
                if (candidates.length > 1) {
                  const pdfRe = /pdf|doc|resume|cv/i
                  const imgRe = /image|png|jpe?g|webp|avatar|photo|pic|img/i
                  const kindMatch = candidates.find((c) => {
                    const meta = `${c.getAttribute('accept') || ''} ${c.name || ''} ${c.id || ''}`
                    return preferPdf ? pdfRe.test(meta) : imgRe.test(meta) && !pdfRe.test(meta)
                  })
                  const keyMatch = hintKey
                    ? candidates.find(
                      (c) =>
                        c.id.toLowerCase() === hintKey ||
                        c.name.toLowerCase() === hintKey ||
                        c.id.toLowerCase().includes(hintKey) ||
                        c.name.toLowerCase().includes(hintKey)
                    )
                    : undefined
                  inp = keyMatch || kindMatch || candidates[0]
                } else {
                  inp = candidates[0] || null
                }
              }
            }
            if (!inp) return null
            const token = `ft-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
            inp.setAttribute('data-agent-file-target', token)
            return `[data-agent-file-target="${token}"]`
          }, isPdf)
          .catch(() => null)

        if (containerFileSelector) {
          const targetInput = page.locator(containerFileSelector).first()
          await targetInput.setInputFiles(payload, { timeout: 5000 })
          uploadedViaFallback = true
        }
      }

      // 3. Fallback: click a visible upload button/icon inside the same container and check filechooser / modal
      if (!uploadedViaFallback) {
        const altUploadBtnSel = await loc
          .evaluate((el) => {
            const isVisBtn = (n: Element) => {
              const s = window.getComputedStyle(n)
              if (
                s.display === 'none' ||
                s.visibility === 'hidden' ||
                parseFloat(s.opacity || '1') <= 0.05
              ) {
                return false
              }
              const r = n.getBoundingClientRect()
              return r.width > 4 && r.height > 4 && r.bottom > 0 && r.top < window.innerHeight
            }
            const container =
              el.closest(
                '.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, .card, .panel, .box, .modal, [role="dialog"], [class*="card" i], [class*="section" i], [class*="upload" i], [class*="resume" i], form, .col, .row, section'
              ) || el.parentElement
            if (!container) return null
            const isNavAnchor = (n: Element) => {
              const a = (n.tagName.toLowerCase() === 'a' ? n : n.closest('a')) as HTMLAnchorElement | null
              if (!a) return false
              const h = (a.getAttribute('href') || '').trim()
              return Boolean(h && h !== '#' && !h.startsWith('#') && !/^javascript:/i.test(h))
            }
            const btn = Array.from(
              container.querySelectorAll(
                'button, [role="button"], [class*="upload" i], i[class*="upload" i]'
              )
            ).find((n) => n !== el && !n.contains(el) && isVisBtn(n) && !isNavAnchor(n))
            if (!btn) return null
            const token = `ub-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
            btn.setAttribute('data-agent-upload-btn', token)
            return `[data-agent-upload-btn="${token}"]`
          })
          .catch(() => null)

        if (altUploadBtnSel) {
          const altBtn = page.locator(altUploadBtnSel).first()
          const altChooserPromise = page
            .waitForEvent('filechooser', { timeout: 2500 })
            .catch(() => null)
          await altBtn.click({ timeout: 4000 }).catch(() => { })
          const altChooser = await altChooserPromise
          if (altChooser) {
            await altChooser.setFiles(payload)
            uploadedViaFallback = true
          } else {
            await waitForAnimationsSettled(page, 600)
            const postAltModalCount = await countVisibleModals()
            if (postAltModalCount > preModalCount) {
              return {
                stale: false,
                locator: captured,
                framePath: elInfo?.framePath,
                alreadySettled: true,
                summary: `Opened upload dialog via "${label}"`,
              }
            }
          }
        }
      }

      // 4. Fallback: Dropzone.js hidden file input created outside the form container
      if (!uploadedViaFallback) {
        const isDropzoneEl = await loc
          .evaluate(
            (el) =>
              el.getAttribute('data-agent-dropzone') === 'true' ||
              el.matches('.dropzone, [class*="dropzone" i]')
          )
          .catch(() => false)
        if (isDropzoneEl) {
          const dzHiddenInput = page.locator('input[type="file"].dz-hidden-input')
          if ((await dzHiddenInput.count().catch(() => 0)) === 1) {
            try {
              await dzHiddenInput.first().setInputFiles(payload, { timeout: 5000 })
              uploadedViaFallback = true
            } catch {
              // Fall through to synthetic DragEvent('drop')
            }
          }
        }
      }

      // 5. Final fallback: dispatch synthetic dragenter/dragover/drop events onto a dropzone target
      if (!uploadedViaFallback) {
        const droppedViaZone = await loc
          .evaluate((el, fileSpec) => {
            const sel =
              '[data-agent-dropzone="true"], [class*="dropzone" i], [class*="drop-zone" i], [class*="drop-area" i], .dz-message, [data-dropzone], [ondrop]'
            const target = el.matches(sel) ? el : el.closest(sel)
            if (!target) return false
            try {
              const bin = atob(fileSpec.b64)
              const bytes = new Uint8Array(bin.length)
              for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
              const file = new File([bytes], fileSpec.name, { type: fileSpec.mimeType })
              const dt = new DataTransfer()
              dt.items.add(file)
              for (const evType of ['dragenter', 'dragover', 'drop'] as const) {
                const ev = new DragEvent(evType, {
                  bubbles: true,
                  cancelable: true,
                  dataTransfer: dt,
                })
                target.dispatchEvent(ev)
              }
              return true
            } catch {
              return false
            }
          }, { name: payload.name, mimeType: payload.mimeType, b64: payload.buffer.toString('base64') })
          .catch(() => false)
        if (droppedViaZone) {
          uploadedViaFallback = true
        }
      }

      if (!uploadedViaFallback) {
        return {
          stale: false,
          error: `No file input found inside "${label}". Do NOT give up or assume uploads are unsupported — try clicking the visible upload button/icon (e.g. "icon:upload") to open the upload dialog, or pick a different role="file" element.`,
          summary: `Upload skipped — no file input in "${label}"`,
        }
      }
    }
  }
  await waitForActionSettled(page, 2200)
  await waitForAnimationsSettled(page, 1200)
  return {
    stale: false,
    locator: captured,
    framePath: elInfo?.framePath,
    alreadySettled: true,
    summary: `Uploaded ${payload.name} to "${label}"`,
  }
}
