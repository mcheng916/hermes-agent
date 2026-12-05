import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import type { Page } from './test'

/**
 * Record the Electron renderer with a CDP screencast and encode it to a .webm
 * with ffmpeg (Playwright's own video recording does not cover the Electron
 * default context). CDP only emits a frame when the page repaints, so each
 * frame is held for the real time until the next one (via an ffmpeg concat
 * list) — the result plays back with the test's true pacing.
 *
 *     const stop = await startScreencast(page)
 *     ...actions...
 *     stop('/path/to/recording.webm')
 *
 * Requires ffmpeg on PATH; throws when no frames were captured.
 */
export async function startScreencast(page: Page): Promise<(outFile: string) => void> {
  const cdp = await page.context().newCDPSession(page)
  const frames: { data: string; t: number }[] = []

  cdp.on('Page.screencastFrame', (frame: { data: string; sessionId: number; metadata?: { timestamp?: number } }) => {
    frames.push({ data: frame.data, t: frame.metadata?.timestamp ?? Date.now() / 1000 })
    void cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => undefined)
  })

  await cdp.send('Page.enable')
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, everyNthFrame: 1 })

  return (outFile: string) => {
    void cdp.send('Page.stopScreencast').catch(() => undefined)

    if (!frames.length) {
      throw new Error('screencast captured no frames')
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-screencast-'))

    try {
      const concat: string[] = []
      frames.forEach((frame, index) => {
        const name = `frame_${String(index).padStart(4, '0')}.jpg`
        fs.writeFileSync(path.join(dir, name), Buffer.from(frame.data, 'base64'))
        const hold = Math.min(Math.max((frames[index + 1]?.t ?? frame.t + 0.2) - frame.t, 0.05), 2)
        concat.push(`file '${name}'`, `duration ${hold.toFixed(3)}`)
      })
      // Repeating the final frame makes ffmpeg hold its duration on output.
      const lastName = `frame_${String(frames.length - 1).padStart(4, '0')}.jpg`
      concat.push(`file '${lastName}'`)
      fs.writeFileSync(path.join(dir, 'list.txt'), concat.join('\n') + '\n')

      fs.mkdirSync(path.dirname(outFile), { recursive: true })

      const result = spawnSync('ffmpeg', [
        '-y',
        '-loglevel',
        'error',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        path.join(dir, 'list.txt'),
        '-vf',
        'pad=ceil(iw/2)*2:ceil(ih/2)*2',
        '-fps_mode',
        'vfr',
        '-c:v',
        'libvpx',
        '-b:v',
        '2M',
        outFile,
      ])

      if (result.status !== 0) {
        throw new Error(`ffmpeg failed: ${result.stderr}`)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}
