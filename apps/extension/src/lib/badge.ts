/**
 * Per-tab badge state. Every badge write names a tab, so the count always
 * belongs to the page the user is looking at: a form detected in a background
 * tab sets that tab's badge, and Chrome shows it only once that tab is active.
 *
 * The count belongs to the tab's top-level document, not to a load. Chrome
 * reports status 'loading' then 'complete' for loads that keep the document
 * (a fragment change, pushState, an iframe that loads late) as well as for a
 * new document, and the content script reports only while it sees a form. So
 * a finished load asks Chrome whether the reporting document is still there,
 * and only a replaced document loses its count.
 *
 * This tracking lives in service-worker memory and is lost whenever the
 * worker stops, so nothing that clears badges may rely on it: refreshAll()
 * visits every open tab, and a finished load clears a tab this worker never
 * saw a form in.
 */

export interface BadgeApi {
  setBadgeText(details: { tabId: number; text: string }): Promise<void>;
  setBadgeBackgroundColor(details: { tabId: number; color: string }): Promise<void>;
  /** Ids of every open tab (chrome.tabs.query({}) needs no "tabs" permission). */
  openTabIds(): Promise<number[]>;
  /**
   * True while the document is still the one the tab shows. A message
   * addressed to a document that was replaced, or moved to the back/forward
   * cache, is not delivered, so the content script's reply is the proof.
   */
  documentShown(tabId: number, documentId: string): Promise<boolean>;
}

/** The sending document of a FORM_DETECTED, as chrome.runtime.MessageSender reports it. */
export interface FormSource {
  tabId: number;
  /** Top-frame URL of the reporting document. */
  url: string;
  documentId: string;
  documentLifecycle?: string;
}

const BADGE_COLOR = '#6366f1';

/** A badge write can race a closing tab; Chrome then rejects it, harmlessly. */
function ignore(): void {}

interface TrackedPage {
  url: string;
  documentId: string;
}

export class TabBadges {
  private readonly api: BadgeApi;
  private readonly countMatches: (pageUrl: string) => number;
  /** Last login form reported by each tab's current top-frame document. */
  private readonly pages = new Map<number, TrackedPage>();

  constructor(api: BadgeApi, countMatches: (pageUrl: string) => number) {
    this.api = api;
    this.countMatches = countMatches;
  }

  /** A content script reported a login form in the tab's top frame. */
  formDetected(source: FormSource): void {
    const { tabId, url, documentId, documentLifecycle } = source;
    // A prerendered, back/forward-cached or unloading document is not the
    // page the tab shows.
    if (documentLifecycle !== 'active') return;
    this.pages.set(tabId, { url, documentId });
    this.render(tabId, url);
  }

  /** The tab became active: recompute, since the vault may have changed. */
  activated(tabId: number): void {
    const page = this.pages.get(tabId);
    if (page !== undefined) this.render(tabId, page.url);
  }

  /**
   * The tab finished a load. Keep the count if the reporting document is
   * still shown; clear it if a new document replaced it.
   */
  async loaded(tabId: number): Promise<void> {
    const page = this.pages.get(tabId);
    if (page === undefined) {
      await this.api.setBadgeText({ tabId, text: '' }).catch(ignore);
      return;
    }
    const shown = await this.api.documentShown(tabId, page.documentId).catch(() => false);
    // A report from a new document may have replaced the entry meanwhile.
    if (shown || this.pages.get(tabId) !== page) return;
    this.pages.delete(tabId);
    await this.api.setBadgeText({ tabId, text: '' }).catch(ignore);
  }

  /** The tab was closed; Chrome drops its badge itself. */
  removed(tabId: number): void {
    this.pages.delete(tabId);
  }

  /**
   * Recompute every open tab, e.g. after the vault locks or unlocks or when
   * the worker starts. A tab this worker has no form for is cleared, so a
   * count left by an earlier worker never outlives a lock.
   */
  async refreshAll(): Promise<void> {
    const open = await this.api.openTabIds().catch((): number[] => []);
    for (const tabId of new Set([...open, ...this.pages.keys()])) {
      const page = this.pages.get(tabId);
      if (page !== undefined) this.render(tabId, page.url);
      else this.api.setBadgeText({ tabId, text: '' }).catch(ignore);
    }
  }

  private render(tabId: number, pageUrl: string): void {
    const n = this.countMatches(pageUrl);
    this.api.setBadgeText({ tabId, text: n > 0 ? String(n) : '' }).catch(ignore);
    if (n > 0) this.api.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR }).catch(ignore);
  }
}
