/**
 * Brings a person's own microphone and camera back when the device lets go of them.
 *
 * ACS says when it happens (its "media diagnostics"), but only on screen - and a young
 * student never notices: the teacher sees a black or stuck square, or the student talks and
 * nobody hears. Here each is switched off and on again by itself, which asks the device for
 * it afresh:
 *
 *   microphone stopped    on but sending no sound (another app took it, the device stalled)
 *   microphone cut out    the device muted it by itself - not the person, and not the
 *                         teacher's "mute all" (`mutedByOthers`), which is left alone
 *   camera stopped        the device stopped it (a phone does, for a page in the background)
 *   camera froze          on, but no new picture
 *   camera did not start  turned on, and the device refused or never answered
 *
 * A restart waits until the page is in front again and the device has had a moment, and
 * each happens at most three times in five minutes; after that the person is told what to
 * check, once. Across the school, 40-70 cameras stopped and 50-75 froze each day, and
 * 10-24 microphones cut out; the microphone restart alone (18 Nov) took "microphone not
 * working" from 15-24 a day to 0-5. KG2's teacher asked for the cameras on 4 Dec.
 */

/** The diagnostics this needs, as ACS reports them on the call (true = happening now). */
export type MediaDiagnostics = Record<string, { value: number | boolean } | undefined> | undefined

export interface DeviceControls {
  mute(): Promise<void>
  unmute(): Promise<void>
  stopCamera(): Promise<void>
  startCamera(): Promise<void>
}

export interface DeviceRecoveryOptions {
  controls: DeviceControls
  /** The call page has gone away: do nothing more. */
  isGone: () => boolean
  /** Tell the person something, once, when restarting has not helped. */
  warn: (message: string) => void
  // Seams for tests.
  now?: () => number
  later?: (run: () => void, ms: number) => void
  inFront?: (run: () => void) => void
}

/** What changed this time, for the caller's own response (a teacher's device eases off). */
export interface DeviceChange {
  microphoneStopped: boolean
  cameraFroze: boolean
}

export const RESTARTS_ALLOWED = 3
export const RESTART_WINDOW_MS = 5 * 60_000
/** The device's moment to let go before it is asked again. */
export const SETTLE_MS = 1500
/** A microphone that is still stopped this long after a restart is restarted again. */
export const STILL_STOPPED_MS = 15_000
/** A cut-out microphone this soon after the teacher's "mute all" was the teacher. */
export const MUTED_BY_TEACHER_MS = 10_000

export const MICROPHONE_ADVICE =
  'Your microphone keeps stopping, so the class may not hear you. Close other apps that use it (WhatsApp, Zoom, Google Meet), or plug in earphones with a microphone.'
export const CAMERA_ADVICE =
  'Your camera keeps stopping, so the class may not see you. Close other apps that use the camera (WhatsApp, Zoom, Google Meet, the camera app), then turn your camera on again.'

/** Runs once the page is the one in front (straight away when it already is). */
export function whenPageInFront(run: () => void): void {
  if (document.visibilityState === 'visible') {
    run()
    return
  }
  const onShow = () => {
    if (document.visibilityState !== 'visible') return
    document.removeEventListener('visibilitychange', onShow)
    run()
  }
  document.addEventListener('visibilitychange', onShow)
}

export class DeviceRecovery {
  private readonly controls: DeviceControls
  private readonly isGone: () => boolean
  private readonly warn: (message: string) => void
  private readonly now: () => number
  private readonly later: (run: () => void, ms: number) => void
  private readonly inFront: (run: () => void) => void

  private micFailing = false
  private micCut = false
  private wasUnmuted = false
  private cameraFrozen = false
  private cameraStopped = false
  private cameraFailed = false
  private mutedByOthersAt = Number.NEGATIVE_INFINITY

  private micRestarts: number[] = []
  private camRestarts: number[] = []
  private toldAboutMic = false
  private toldAboutCamera = false
  private cameraRestarting = false

  constructor(options: DeviceRecoveryOptions) {
    this.controls = options.controls
    this.isGone = options.isGone
    this.warn = options.warn
    this.now = options.now ?? Date.now
    this.later = options.later ?? ((run, ms) => void window.setTimeout(run, ms))
    this.inFront = options.inFront ?? whenPageInFront
  }

  /** The teacher (or anyone allowed) muted this person from their side. */
  mutedByOthers(): void {
    this.mutedByOthersAt = this.now()
  }

  /** Each state change of a connected call: its latest media diagnostics and mute state. */
  update(media: MediaDiagnostics, isMuted: boolean): DeviceChange {
    const failingNow = media?.microphoneNotFunctioning?.value === true
    const cutNow = media?.microphoneMuteUnexpectedly?.value === true
    const frozenNow = media?.cameraFreeze?.value === true
    const stoppedNow = media?.cameraStoppedUnexpectedly?.value === true
    const failedNow = media?.cameraStartFailed?.value === true || media?.cameraStartTimedOut?.value === true

    const change: DeviceChange = {
      microphoneStopped: failingNow && !this.micFailing,
      cameraFroze: frozenNow && !this.cameraFrozen,
    }

    // Newly stopped, or still stopped a while after the last restart.
    const lastRestart = this.micRestarts[this.micRestarts.length - 1] ?? Number.NEGATIVE_INFINITY
    if (failingNow && !isMuted && (!this.micFailing || this.now() - lastRestart > STILL_STOPPED_MS)) {
      this.restartMicrophone()
    }
    // Cut out while it was on: on again, unless the teacher muted the class just now (the
    // teacher's mute can be reported a moment after, so it is looked at once settled).
    if (cutNow && !this.micCut && (this.wasUnmuted || !isMuted)) {
      this.inFront(() =>
        this.later(() => {
          if (!this.isGone() && this.now() - this.mutedByOthersAt > MUTED_BY_TEACHER_MS) this.restartMicrophone()
        }, SETTLE_MS),
      )
    }
    if ((stoppedNow && !this.cameraStopped) || change.cameraFroze || (failedNow && !this.cameraFailed)) {
      this.restartCamera()
    }

    this.micFailing = failingNow
    this.micCut = cutNow
    this.cameraFrozen = frozenNow
    this.cameraStopped = stoppedNow
    this.cameraFailed = failedNow
    this.wasUnmuted = !isMuted
    return change
  }

  private allowed(restarts: number[]): number[] {
    const now = this.now()
    return restarts.filter((t) => now - t < RESTART_WINDOW_MS)
  }

  private restartMicrophone(): void {
    this.micRestarts = this.allowed(this.micRestarts)
    if (this.micRestarts.length >= RESTARTS_ALLOWED) {
      if (!this.toldAboutMic) {
        this.toldAboutMic = true
        this.warn(MICROPHONE_ADVICE)
      }
      return
    }
    this.micRestarts.push(this.now())
    void (async () => {
      try {
        await this.controls.mute()
        await this.controls.unmute()
      } catch (error) {
        console.warn('The microphone could not be restarted', error)
      }
    })()
  }

  private restartCamera(): void {
    if (this.cameraRestarting) return
    this.camRestarts = this.allowed(this.camRestarts)
    if (this.camRestarts.length >= RESTARTS_ALLOWED) {
      if (!this.toldAboutCamera) {
        this.toldAboutCamera = true
        this.warn(CAMERA_ADVICE)
      }
      return
    }
    this.camRestarts.push(this.now())
    this.cameraRestarting = true
    this.inFront(() =>
      this.later(() => {
        void (async () => {
          try {
            if (this.isGone()) return
            try {
              await this.controls.stopCamera()
            } catch {
              // Already off: the stop is only there for a frozen camera.
            }
            if (!this.isGone()) await this.controls.startCamera()
          } catch (error) {
            console.warn('The camera could not be restarted', error)
          } finally {
            this.cameraRestarting = false
          }
        })()
      }, SETTLE_MS),
    )
  }
}
