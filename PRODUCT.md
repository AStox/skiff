# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Electron, plain HTML/CSS/JS shell, no framework and no build step. Chosen with the user over a Chromium fork to avoid maintaining one.

## Users

One user, Adam, using it as a daily browser on macOS, plus the AI agents he asks to change it.

## Product Purpose

A local-first browser that keeps the parts of Arc Adam liked: spaces, vertical tabs, favorites and reversible auto-archive. It adds independently replaceable local components and manual, opt-in encrypted sync without a hosted account.

## Positioning

A small browser host owns sessions, native page views and persistence. Stock and user-owned components provide independently replaceable UI and behavior through one typed command registry. Owner automation uses the local API; agents receive explicit, revocable scopes rather than owner credentials.

## Capabilities and Constraints

- Spaces, vertical tabs, favorites that belong to one space and show as icon tiles, auto-archive that never touches favorites and can always be undone.
- A command bar (Cmd+T for a new tab, Cmd+L to edit the current address) that completes the top result inline and lists open tabs, known sites and archived tabs. Tab on a site turns the bar into a search of that site, from a built-in table of sites that is plain data in the shell. Text that reads like a question or request goes to the agent on Enter and plain words to a web search, by a local rule that makes no network or model call; for a few seconds after either opens a tab (or until its page is clicked), a small pill beside the tab offers the other one (`tabs.reroute`), in the Layer ear.
- Trails can be nested and collapsed. Persisted folders can be nested or empty.
- Pinning and favoriting by drag, with a preview of the exact result before you let go. No pin or star buttons.
- Any tab or window can move to another space: drag it onto a space dot, or right-click the page and pick Move to Space (`tabs.move`). It takes that space's profile, so a Dev tab moved to Work reloads signed in as Work; a link peek moved to a space becomes a real tab there. Spaces on one profile keep the live page.
- One incognito space. Cmd+Shift+N or a command bar row opens it, and the same key or row closes it. Its tabs, cookies and site data live in memory and are gone when it closes. Nothing in it is saved or archived.
- Site icons are saved as local files. Opening a page saves its icon. Imported tabs use the icons Arc saved. Startup and import ask a site once for an icon no one has yet, without credentials.
- Web pages never get the command API.
- uBlock Origin is built in: installed from its GitHub release at first launch, updated in place while Skiff runs, its dashboard one click away in Settings. Other unpacked Chrome extensions load from the profile (`extensions.add`, or `extensions.download` with a GitHub release), but Electron lacks part of Chrome's API, so they may not work; uBlock Origin Lite cannot. Manifest V3 service workers get the same tab, window and notification shims as background pages, and `windows.create({type: 'popup'})` opens a real small window near the top right of Skiff's, in the extension's session, that shows only that extension's own pages and reports `windows.onRemoved` when closed by hand. That is enough for the Rabby wallet, which is not built in: install it with `extensions.download` from its latest release, open its panel from its button on the card, and sites get `window.ethereum` and approval windows.
- ACP agents remain user-selected processes with their own credentials. Page inclusion is deliberate, never automatic capture. Browser access requires explicit tab/space and read/mutation grants; optional component tools require separate selection. Opt-in local transcripts support configurable retention, search, export, deletion and read-only recovery. Failed ACP restoration requires a fresh session, without hidden replay of local transcripts. Private chats are not persisted by Skiff.
- Layer is the one interface. The Buoy is the command bar: Cmd+T, Cmd+S or a click on it grows the pill into a card in the middle of the desk, with the bar's input on top and, while it is empty, the space's favorites, a row of status chips (Unread, Active, In progress, Done, Pinned, All) and one list of its tabs with a status mark on each row, then settings below; a pick or Escape shrinks it back into the pill. An extension's button on the card turns the card into that extension's panel: the same box morphs to the popup's size, with a slim header (icon, name, back to the command bar, close) and the popup's own page below it. The panel stays open while it is used, wherever you click, and is dragged by its header; it closes with its close button, Escape, the extension closing its own popup, or another app taking the keyboard, and Cmd+T turns it back into the bar. Resting, the pill is the space's dot and the tabs themselves as icons: every space has a segment on a background in its colour (the active one stronger) with its favorites (grey until opened) and its open tabs, each icon of another space naming its space in its tooltip, each agent tab with a dot for its state. A setting gives every space its own pill instead, each dragged to its own place.
- One desk for all spaces: the desk shows the windows of every ordinary space at once, so work tabs can sit next to dev tabs. A space decides which sign-in (profile) a new tab gets, how the lists group tabs and what the Buoy shows; switching space moves no window, it only changes the active space and brings that space's active tab forward. Bringing any window forward (a click, the tab list, a favorite) makes its space the active one. Each window, its ear, ring and exposé card, wears its own space's colour, whichever space is active. Incognito keeps its own desk: while it is open only its windows show, and the desk slides between the two sets.
- A two finger swipe up on the Buoy or a window's ear spreads every ordinary space's windows out across the screen as Mission Control does, following the fingers: stop or reverse early and everything glides back, go past the commit point and it opens (web pages never trigger it, so scrolling a page is never interrupted); a click brings one forward, a swipe down or Escape puts them back.
- The "Tab layout" setting (`settings.set {tabLayout}`: free or full) is Free by default, where each window stays where you put it. In Full the desk arranges its shown windows, of every ordinary space, at once, and again when one opens, closes, hides, shows or the desk resizes: a window with no shown parent takes the whole desk area inside the 8px margin, and a tab opened from a window (a page's link, an extension, `tabs.create {parentId}`) splits its parent's place in two, the parent keeping the left half (top half when the place is taller than wide) and the new tab taking the other, 1px apart. Tabs opened from either of them split their own place the same way; a place too small to halve (a page under 240 by 160) is shared like browser tabs. A closed or hidden window gives its half back, and a window whose parent is hidden is a root. Windows in a split touch, so their frames lie under their pages and the ring is a solid 1px seam; a window alone in the area keeps the shadow. Arrangement is computed, never saved over a window's own rect: dragging, resizing or tiling a window in Full snaps it back, and Free returns every window to where it was. Bringing a window forward in Full brings its whole split group with it, the window on top. Windows stacked at exactly the same rect share the ear row in tab order like a browser tab strip, the widest ears shrinking first down to the icon alone, so every window keeps an ear and bringing one forward never moves any ear; elsewhere the front window's ear goes first.
- The "Hide the tab above pages" setting (`settings.set {hideEars}`) is on by default: a window has no ear, so a page fills its whole place, in Full down to the 8px margin on every side, and the Buoy is the tab navigator: hovering a tab's icon slides a label with its name out of the pill toward the middle of the desk. In Free a window is moved by its straight top edge (double click fills) and its corners resize; turned off, each window wears its ear again.
- On a Mac with several desktops every desktop has its own Layer desk window, so switching desktops slides each desktop's own pages in and out and never shows the ones just left. Skiff never switches desktops: each tab belongs to the desktop it was opened on, the desk shows only the current desktop's tabs, and the tab list and exposé show every desktop's tabs under its "Desktop N" label; picking a tab from another desktop moves it to this one. A desktop Skiff has not seen yet shows an empty desk for a moment before its window arrives.
- Arc import with isolated profile sessions and optional local password and sign-in migration. Sensitive imports require native consent; passwords fill only after choosing an account for the exact site. Icons come from Arc's own saved icons first. A site Arc had no icon for is asked once, without sign-ins. Imported space backgrounds keep Arc's colors, left to right with overlays top to bottom.
- Searchable settings and commands, find in page, reversible reader mode, split view, user link peek, history, downloads, per-profile site permissions and persisted zoom, profile management and external-link routing.
- Opt-in memory saver protects active or unsafe pages. Waking a discarded page reloads it; arbitrary JavaScript and scroll state are not preserved. Crashed pages can be reloaded.
- Components have discoverable source, owned copies, check/preview/apply/revert, global or per-space role bindings, manifest-declared scalar settings with owner and value provenance, versioned storage and safe-mode recovery that loads the bundled Layer and ignores user components. Local backends are trusted Node programs, not an OS sandbox. Webpage preloads expose no privileged API.
- Manual end-to-end encrypted sync uses a user-provided WebDAV endpoint or shared folder. Pairing and unlock are explicit. Cookies, passwords, private state, transcripts and component source do not sync.
- Initial isolated Linux native smoke covered find, reader, split, peek and history with page and cookie continuity. Wider native review and macOS acceptance are not claimed complete.
- "Skiff" is a working name.

## Product Principles

1. Fewer features, each one replaceable.
2. The interface and agents use the same commands.
3. Nothing the browser does on its own (archiving, closing) loses a tab for good. Incognito is the chosen exception.
4. The page is the point; the shell stays quiet.
