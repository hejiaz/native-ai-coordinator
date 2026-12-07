export interface BrowserAttributeIdentityDescriptor {
  source?: 'attribute';
  selector: string;
  attribute: string;
}

export interface BrowserLocationIdentityDescriptor {
  source: 'location_path';
  prefix: string;
  /** An id starting with this is the page's own placeholder for a conversation not yet assigned one. */
  placeholderPrefix?: string;
  /** The form of a conversation's final id: an id of any other form is such a placeholder too. */
  idPattern?: string;
}

export type BrowserIdentityDescriptor = BrowserAttributeIdentityDescriptor | BrowserLocationIdentityDescriptor;

/**
 * Where the provider's page shows its signed-in account: an element's visible text, or one of its rendered or
 * accessibility attributes (`aria-label`, `alt`, `title`, `src`, `href`). `pattern`, when present, has one capture
 * group whose match is the account id. Page storage and script data are never a source.
 */
export type BrowserAccountIdentityDescriptor = (
  | { source?: 'attribute'; selector: string; attribute: 'aria-label' | 'alt' | 'title' | 'src' | 'href'; pattern?: string }
  | {
    source: 'text'; selector: string; pattern?: string;
    /** The element shows the account first and more after it (a name before its plan): its first text is read. */
    firstText?: true;
  }
  /**
   * An account control, read as a person reads it: the one labelled element inside it (an avatar labelled with the
   * name), else its own first text (a name before its plan).
   */
  | { source: 'name'; selector: string }
) & {
  /**
   * The page's own account button, for a page that shows the account only in the menu it opens. Pressed only in a
   * tab the extension opened for the read, never in one of the user's tabs.
   */
  reveal?: string;
  /**
   * What only the provider's signed-out page draws. An identify reads the account signed out only where the page draws
   * it and holds nothing of its account; a provider without one never reads signed out.
   */
  signedOut?: string;
  /** The id read is no name the account-holder knows (an avatar image's address): no view names the account by it. */
  opaque?: true;
};

export interface BrowserControlTarget {
  selector: string;
  accessibleName?: string;
  /** Where a menu entry's name is, within the entry: the target answers to that text alone. */
  name?: string;
}

export interface BrowserSettingDescriptor {
  source?: 'attribute' | 'presence' | 'presence_map' | 'text';
  /** Every source but presence_map reads one element; presence_map reads only its markers. */
  selector?: string;
  attribute?: string;
  /** For a text observation, a pattern with one capture group: the group is the value, and a label it misses is unobserved. */
  pattern?: string;
  /**
   * For a text observation of a control that shows its value first and more after it (a model before its effort):
   * its first text is read, at any depth, whatever its label.
   */
  firstText?: true;
  /** For presence observations, zero matches map to absentValue and one match maps to presentValue. */
  presentValue?: string;
  absentValue?: string;
  /**
   * Exact active-state markers for mutually exclusive tool modes; a named marker counts only the matches with that exact
   * accessible name. No markers means the page shows no other mode.
   */
  markers?: Readonly<Record<string, string | BrowserControlTarget>>;
  /** Bounded controls opened in order immediately before selecting an option. */
  prepare?: readonly (string | BrowserControlTarget)[];
  options?: Readonly<Record<string, string | BrowserControlTarget>>;
  /** Maps a provider-visible attribute value to the canonical catalog id. Unlisted values remain unknown. */
  values?: Readonly<Record<string, string>>;
  /**
   * 'account' where the page keeps the setting for the account across chats rather than for one chat: a bound chat
   * sets it again before it is reopened or used. Needs options. Any other setting is only checked in a bound chat.
   */
  scope?: 'account';
  /**
   * Where the menu the one prepare control opens lists what it offers, read by each entry's name; `ignore` names the
   * entries that are not choices of this setting, and `checked` matches the one entry the menu marks as chosen, read
   * when the page shows the setting nowhere else.
   */
  list?: {
    selector: string; name?: string; ignore?: readonly string[]; checked?: string;
    /**
     * The entry of a menu that opens on a view of its own, which shows the list where the menu shows none of it yet
     * (chatgpt.com's "Select model" view toggle).
     */
    view?: string | BrowserControlTarget;
    /** What an entry shows, in its text or a note to assistive technology, when the account's plan cannot pick it. */
    unavailable?: string;
  };
}

/**
 * The unit a provider draws each message in, a user message or a reply (one per exchange on some pages), and the
 * attribute it keys that unit by. A turn begins after the unit holding the newest message when it was prepared, and a
 * reply is known by the key of the unit it is drawn in, on any page of its chat.
 */
export interface BrowserTurnUnit {
  selector: string;
  key: string;
}

/**
 * A plan-confirming mode's run, read by its own objects: the status card the run draws after the turn's message, what
 * the card matches once its run has ended, the control on the card (or the card itself) that opens a finished run's
 * report where the page draws no panel for it, the panel the run draws its report in, outside the chat's replies, and
 * the report read inside that panel.
 */
export interface BrowserRunObjects {
  card: string;
  done: string;
  open: string;
  panel: string;
  report: string;
  /** How the report cites its sources, where it does. */
  citations?: BrowserCitations;
}

/**
 * A report's footnotes: each footnote marker, holding no text, the attribute that numbers it, and the sources those
 * numbers count from 1, each an entry the run's panel lists, with or without a link, titled by what the title selector
 * matches inside it.
 */
export interface BrowserCitations {
  marker: string;
  number: string;
  source: string;
  title: string;
}

/** Native report frame and its existing export controls, declared by the provider mode. */
export interface BrowserReportDescriptor {
  frame: string;
  status: string;
  done: string;
  text: string;
  /** Native app read surface to bring into view while its report frame is absent; never a completion signal. */
  surface?: string;
  export?: { menu: string; item: string; name: string };
}

/** A reply's referenced document, linked by its native control and panel accessible names. */
export interface BrowserDocumentDescriptor {
  open: string;
  panel: string;
  openNamePrefix: string;
  panelNamePrefix: string;
}

export interface BrowserResponseDescriptor {
  /** Every reply, each matched once as a whole, in page order. */
  selector: string;
  /**
   * The parts of a reply that are its text, in page order, where the reply also shows other things (a thinking block,
   * a status line); without it the whole reply is its text.
   */
  text?: string;
  /** Affirmative terminal marker in the reply's own keyed turn unit; null when native evidence is still missing. */
  finished: string | null;
  /** What a reply the provider ended without an answer shows inside it, where the provider draws such a reply. */
  failed?: string | BrowserControlTarget;
  /** What a reply the provider cut off shows inside it (its Continue control), where the provider draws one. */
  incomplete?: string | BrowserControlTarget;
  /** What a reply draws that is no part of its text: a code block's header (its language label and buttons), a chip. */
  leftOut?: string;
  /** The control in a reply that downloads a document the reply wrote, where the provider draws its documents so. */
  download?: string;
  /** Read the referenced panel with the same text selector, preserving the reply's identity and completion. */
  document?: BrowserDocumentDescriptor;
}

export type BrowserSelectionName = 'nativeMode' | 'model' | 'effort';

export interface BrowserSurfaceControls {
  /**
   * A notice the provider draws over the page that it turned the account away (its usage limit or capacity), read as
   * the account's limit while this page holds the turn's draft. A notice drawn in a reply is `response.limited`.
   */
  limited?: BrowserControlTarget;
  composer: string;
  submit: string;
  /** A control the page shows only while a reply runs; null for a page that shows none. */
  busy: string | null;
  /** Each user message in the transcript; a turn is sent once one after its anchor shows its text. */
  userTurn: string;
  response: BrowserResponseDescriptor;
  turnUnit: BrowserTurnUnit;
  /** Candidate provider-owned controls a tool mode shows after submit and needs activated before its run starts. */
  confirmAfterSubmit?: readonly BrowserControlTarget[];
  /** The run a confirmation starts; present exactly with confirmAfterSubmit. */
  run?: BrowserRunObjects;
  report?: BrowserReportDescriptor;
  /** The account's recent chats the page lists, where a provider can take a turn into a chat its page does not show. */
  recentChat?: BrowserRecentChat;
}

/** Each listed chat: its entry, the attribute holding `idPrefix` and its id, and its page, `path` and the id. */
export interface BrowserRecentChat {
  selector: string;
  key: string;
  idPrefix: string;
  path: string;
}

export interface BrowserSurfaceProfile {
  schemaVersion: 1;
  id: string;
  providerOrigin: string;
  /** Where the extension opens a fresh chat; a page here has no conversation identity yet. */
  newChatUrl: string;
  browserProfileId: string;
  identity: {
    account: BrowserAccountIdentityDescriptor;
    conversation: BrowserIdentityDescriptor;
  };
  selection: {
    order?: readonly [BrowserSelectionName, BrowserSelectionName, BrowserSelectionName];
    nativeMode: BrowserSettingDescriptor;
    model?: BrowserSettingDescriptor;
    effort?: BrowserSettingDescriptor;
  };
  controls: BrowserSurfaceControls;
}

export function requireRecord(value: unknown, name: string): Record<string, unknown>;
export function rejectUnknownFields(record: object, allowed: ReadonlySet<string>, name: string): void;
