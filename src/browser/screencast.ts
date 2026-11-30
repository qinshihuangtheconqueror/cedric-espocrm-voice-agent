import type { CDPSession, Page } from 'playwright';
import { createLogger } from '../common/logger.js';
import { BINARY_FRAME } from '../core/events.js';

const logger = createLogger('ScreencastBridge');

export class ScreencastBridge {
  private cdp: CDPSession | null = null;
  private running = false;

  constructor(
    private readonly page: Page,
    private readonly onFrame: (frameBuffer: Buffer) => void,
    private readonly shouldDropFrame: () => boolean
  ) {}

  async start(): Promise<void> {
    if (this.running) return;
    this.cdp = await this.page.context().newCDPSession(this.page);
    this.running = true;

    this.cdp.on('Page.screencastFrame', async (payload) => {
      // ALWAYS acknowledge immediately or Chromium stops sending frames
      this.cdp
        ?.send('Page.screencastFrameAck', { sessionId: payload.sessionId })
        .catch(() => {});

      if (this.shouldDropFrame()) return;

      const jpeg = Buffer.from(payload.data, 'base64');
      const packet = Buffer.allocUnsafe(1 + jpeg.length);
      packet[0] = BINARY_FRAME.SCREENCAST_JPEG;
      jpeg.copy(packet, 1);
      this.onFrame(packet);
    });

    await this.cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 68,
      maxWidth: 1280,
      maxHeight: 720,
      everyNthFrame: 1,
    });
    logger.info('CDP Screencast started (1280x720 JPEG)');
  }

  async dispatchMouse(
    action: 'move' | 'down' | 'up' | 'click',
    x: number,
    y: number,
    button: 'left' | 'right' = 'left'
  ): Promise<void> {
    const clampedX = Math.max(0, Math.min(1280, x));
    const clampedY = Math.max(0, Math.min(720, y));
    if (action === 'move') {
      await this.page.mouse.move(clampedX, clampedY);
    } else if (action === 'down') {
      await this.page.mouse.move(clampedX, clampedY);
      await this.page.mouse.down({ button });
    } else if (action === 'up') {
      await this.page.mouse.up({ button });
    } else if (action === 'click') {
      await this.page.mouse.click(clampedX, clampedY, { button });
    }
  }

  async dispatchWheel(deltaX: number, deltaY: number): Promise<void> {
    await this.page.mouse.wheel(deltaX, deltaY);
  }

  async dispatchKey(action: 'down' | 'up', key: string, text?: string): Promise<void> {
    if (action === 'down') {
      if (text && text.length === 1 && key.length === 1) {
        await this.page.keyboard.insertText(text);
      } else {
        await this.page.keyboard.down(key);
      }
    } else {
      if (!(text && text.length === 1 && key.length === 1)) {
        await this.page.keyboard.up(key);
      }
    }
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    try {
      await this.cdp?.send('Page.stopScreencast');
      await this.cdp?.detach();
    } catch {
      // Ignore detach errors during teardown
    }
    this.cdp = null;
  }
}
