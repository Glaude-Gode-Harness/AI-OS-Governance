# AI OS DESIGN.md

> AI OS design baseline

**Generated from governance database** `fdfa0143-9dff-4868-b8aa-b65d7da51023` at 2026-12-15T11:12:35Z UTC · document `aios-design-md` · version `v1` · status `active` · **27 rules**.

Each rule is individually numbered within this document, with its classification and justification (**the why**). Rule IDs are stable across versions.

---

### 1. AI OS is a composition inside DSH, not an app beside it

**Rule:** The AI OS is a composition inside DeepSeek Harness, not an application beside it; it uses the host visual language and adds no second shell.

- **Classification:** Design rule · **Severity:** blocking · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** A second shell or app duplicates conversation, sessions and settings and conflicts with the host's visual language. Composing inside DSH keeps one native environment and one theme.
- **Rule ID:** `rule.design.composition_inside_dsh@1`
- **Source:** docs/ai-os/DESIGN.md Overview

### 2. Tokens are normative

**Rule:** Tokens are normative: runtime source is the installed DSH theme plus project aliases; a runtime alias wins when both exist.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** A design summary can drift from the runtime theme, and literal values would freeze one theme's appearance. Making runtime tokens authoritative keeps aliases correct when both exist.
- **Rule ID:** `rule.design.tokens_normative@1`
- **Source:** docs/ai-os/DESIGN.md Overview

### 3. Centre column is Conversation and Trajectory

**Rule:** The centre column is the native Conversation and Trajectory; project work never replaces it.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** Replacing Conversation and Trajectory with project UI breaks the host's core interaction and removes the audit view of the agent's work. Keeping the centre native preserves that contract.
- **Rule ID:** `rule.design.centre_native@1`
- **Source:** docs/ai-os/DESIGN.md Layout

### 4. Right Sidebar hosts workspace tabs

**Rule:** The right Sidebar hosts workspace tabs (files, terminal, browser, review, plan tasks, Project Lab); the Start guide is the menu launcher and picking a card opens its tab.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** Project surfaces spread across other regions compete with the native centre and fragment navigation. Right-sidebar tabs plus a data-driven Start launcher keep workspace access in one declared place.
- **Rule ID:** `rule.design.right_sidebar_workspace@1`
- **Source:** docs/ai-os/DESIGN.md Layout

### 5. Left Sidebar contents

**Rule:** The left Sidebar holds workspaces, sessions, Plugins, Automation tasks, More and account.

- **Classification:** Design rule · **Severity:** minor · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** Adding project entries to the left sidebar changes host navigation and duplicates workspace entry points. Keeping the published contents preserves the host's navigation model.
- **Rule ID:** `rule.design.left_sidebar_contents@1`
- **Source:** docs/ai-os/DESIGN.md Layout

### 6. Settings uses the native dialog sections

**Rule:** Settings is the native Settings dialog with Account, General, Models, Built-in plugins, Agent presets and plugin sections.

- **Classification:** Design rule · **Severity:** minor · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** A custom settings surface can bypass the Settings service and its auditing. Using the native dialog sections keeps settings durable, discoverable and consistent with plugins.
- **Rule ID:** `rule.design.settings_native@1`
- **Source:** docs/ai-os/DESIGN.md Layout

### 7. No parallel app or iframe shell

**Rule:** No left-sidebar entry for project work, no parallel app, no iframe shell.

- **Classification:** Design rule · **Severity:** blocking · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** A parallel app or iframe shell creates a second shell inside the host that bypasses tokens, focus handling and navigation. Prohibiting it keeps the experience native and accessible.
- **Rule ID:** `rule.design.no_parallel_or_iframe@1`
- **Source:** docs/ai-os/DESIGN.md Layout

### 8. Use semantic host tokens

**Rule:** Use semantic host tokens for backgrounds, borders, text and states; developer surfaces follow host menu surface tokens; glass cards use project glass tokens, never literal colours.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** Literal colours and one-off surfaces drift from the theme and fail in dark mode. Semantic host tokens and project glass tokens keep backgrounds, borders and states consistent.
- **Rule ID:** `rule.design.semantic_tokens_only@1`
- **Source:** docs/ai-os/DESIGN.md Colour and surfaces

### 9. No inline hex/rgb/rgba in components

**Rule:** Inline hex, rgb() and rgba() values are forbidden in components; add or map a token instead; only browser-stored sidebar image overrides are excepted.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** Inline hex, rgb() and rgba() bypass token overrides and make theming impossible to audit. Requiring a token mapping keeps colours governed; the stored sidebar image is the one documented exception.
- **Rule ID:** `rule.design.no_inline_colours@1`
- **Source:** docs/ai-os/DESIGN.md Colour and surfaces

### 10. Light and dark are first-class

**Rule:** Light and dark are first-class: resolved scheme is body[data-ds-dark-theme]; theme values are CSS variables on that attribute, never one baked asset or colour; every surface is reviewed in both.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** A single baked asset or colour can only match one scheme and breaks the other. Theme values as CSS variables on the dark-theme attribute let both schemes stay first-class and reviewed.
- **Rule ID:** `rule.design.light_dark_first_class@1`
- **Source:** docs/ai-os/DESIGN.md Colour and surfaces

### 11. Typography rules

**Rule:** Inherit the host body font; labels 11px, body 13px, headings 14–20px; use project aliases; no new font family, no tracked-capital labels, no italics inside roman headings.

- **Classification:** Design rule · **Severity:** minor · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** New fonts, tracked capitals and italics inside roman headings fragment the host's type hierarchy. The defined scale and aliases keep labels and headings consistent across surfaces.
- **Rule ID:** `rule.design.typography_rules@1`
- **Source:** docs/ai-os/DESIGN.md Typography, spacing and radius

### 12. Spacing and radius scale

**Rule:** Use the 4/8/12/16 spacing scale and the 6px/10px/pill radii.

- **Classification:** Design rule · **Severity:** minor · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** Ad-hoc spacing and radius values produce inconsistent density and visually break alignment with host components. The 4/8/12/16 scale and defined radii keep layout predictable.
- **Rule ID:** `rule.design.spacing_radius_rules@1`
- **Source:** docs/ai-os/DESIGN.md Typography, spacing and radius

### 13. Menus and guides are declared by data

**Rule:** Menus, guides and project menus are records (menu.coding, level, item with action and capability ids); the menu model comes from the environment profile and generated registry; the DB is authority when the profile store is live.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** Menus hardcoded in components cannot be governed or changed without a code deploy and diverge from the environment profile. Data-declared menus with DB authority keep navigation a record.
- **Rule ID:** `rule.design.menus_declared_by_data@1`
- **Source:** docs/ai-os/DESIGN.md Components and patterns

### 14. Settings changes are durable and audited

**Rule:** Plugin Settings sections render through the Settings service; changes are durable and audited.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** Settings that only live in local UI state are lost on reload and leave no record of who changed them. The Settings service makes changes durable and audited.
- **Rule ID:** `rule.design.settings_durable_audited@1`
- **Source:** docs/ai-os/DESIGN.md Components and patterns

### 15. Administration returns redacted receipts, never secrets

**Rule:** Watchdog administration is a Host-only request/receipt contract; its agent-facing surface returns redacted receipts, never provider secrets.

- **Classification:** Design rule · **Severity:** blocking · **Obligation:** must · **Domain:** domain.harness
- **Why:** An agent-facing admin surface that returns provider secrets exposes credentials to agents and logs. The Host-only request/receipt seam returns redacted receipts only.
- **Rule ID:** `rule.design.administration_redacted@1`
- **Source:** docs/ai-os/DESIGN.md Components and patterns

### 16. Watchdog monitor is default; enforcement gated

**Rule:** Watchdog status is a compact header chip; the Supervisor page owns controls; monitor is the default and enforcement stays gated.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.harness
- **Why:** An enforcement default could take irreversible actions before the user has reviewed watchdog behavior. Monitor-first with gated enforcement keeps the default safe and controls on the Supervisor page.
- **Rule ID:** `rule.design.watchdog_monitor_default@1`
- **Source:** docs/ai-os/DESIGN.md Components and patterns

### 17. Session supervision is monitor-only

**Rule:** Session supervision is monitor-only and shows typed receipts and deterministic incident fingerprints.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.harness
- **Why:** Session control from the UI could pause or alter sessions based on a heuristic. Monitor-only supervision with typed receipts and deterministic fingerprints lets the owner inspect without side effects.
- **Rule ID:** `rule.design.session_supervision_monitor_only@1`
- **Source:** docs/ai-os/DESIGN.md Components and patterns

### 18. Agents receive scoped copies, not broad source access

**Rule:** The Workspace files tab lists the session workspace and opens files; agents receive scoped copies from the Watchdog rather than broad source access.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.harness
- **Why:** The files tab needs to show workspace content, but broad source access from agents crosses the scoped-copy boundary. Listing the session workspace while agents receive Watchdog copies preserves that separation.
- **Rule ID:** `rule.design.files_scoped_copies@1`
- **Source:** docs/ai-os/DESIGN.md Components and patterns

### 19. Empty/loading/error/unknown states are visible and typed

**Rule:** Empty, loading, error and unknown states are visible, typed and bounded; never a raw locale key, a dead control or a blank card.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** Missing states leave raw locale keys, dead controls or blank cards that look like bugs or hide failures. Typed, bounded empty/loading/error/unknown states make every failure visible.
- **Rule ID:** `rule.design.states_visible_typed@1`
- **Source:** docs/ai-os/DESIGN.md Components and patterns

### 20. Use host motion tokens

**Rule:** Use host motion tokens; no bespoke animation library.

- **Classification:** Design rule · **Severity:** minor · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** A bespoke animation library adds weight and motion that ignores host reduced-motion and timing tokens. Host motion tokens keep transitions consistent and accessible.
- **Rule ID:** `rule.design.motion_tokens@1`
- **Source:** docs/ai-os/DESIGN.md Motion, focus and accessibility

### 21. Focus and ARIA requirements

**Rule:** Focus is always visible through the focus ring token; controls are buttons or inputs with aria-label, aria-current, aria-pressed or aria-expanded as appropriate; menus are keyboard navigable, Escape closes, and the active route is marked aria-current=page.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** Keyboard users and assistive technology lose their position and control state when focus is hidden or ARIA is missing. The focus ring, labels and keyboard behavior keep menus and routes operable.
- **Rule ID:** `rule.design.focus_aria@1`
- **Source:** docs/ai-os/DESIGN.md Motion, focus and accessibility

### 22. Design review gates

**Rule:** scripts/design-check.mjs scans TSX for literal colours, inline styles and missing tokens; scripts/render-check.mjs renders registered surfaces with host locale; the design review is owned by rt/design-layout with author ≠ reviewer; approval requires light/dark parity, token coverage, no slot/factory error and no literal token-key leak.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** Design regressions like literal colours or missing tokens are easy to miss in review and compound across surfaces. The scan and render checks plus an independent designer seat enforce parity and token coverage.
- **Rule ID:** `rule.design.review_gates@1`
- **Source:** docs/ai-os/DESIGN.md Review gates

### 23. The design system is itself governed

**Rule:** DESIGN.md is a document projection (design/design-md), immutable in the DB and verified in the workspace.

- **Classification:** Design rule · **Severity:** major · **Obligation:** must · **Domain:** domain.harness
- **Why:** If DESIGN.md can be edited in the workspace independently, the visual baseline silently diverges from the record reviewers cite. Making it an immutable verified projection keeps the design system itself governed.
- **Rule ID:** `rule.design.design_system_governed@1`
- **Source:** docs/ai-os/DESIGN.md Review gates

### 24. Right Sidebar tabs dock, split and go fullscreen

**Rule:** Tabs in the right Sidebar workspace dock, split and go fullscreen.

- **Classification:** right-sidebar-tabs · **Severity:** minor · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** Pins the expected workspace interaction so the right Sidebar behaves as a dockable host surface.
- **Rule ID:** `rule.design.right_sidebar_tab_behavior@1`
- **Source:** docs/ai-os/DESIGN.md Layout

### 25. Settings controls cover theme, language, permissions, models and plugins

**Rule:** Native Settings sections provide controls for theme, language, permissions, models and plugin settings.

- **Classification:** settings-controls · **Severity:** minor · **Obligation:** definition · **Domain:** domain.ai_os
- **Why:** Ensures the settings surface covers the host controls users expect rather than a partial custom panel.
- **Rule ID:** `rule.design.settings_controls_scope@1`
- **Source:** docs/ai-os/DESIGN.md Components and patterns

### 26. Administration uses the Plugins page, plugin settings and Agent presets

**Rule:** Administration surfaces are the native Plugins page (install/enable/configure bundles), plugin settings and Agent presets.

- **Classification:** administration-surfaces · **Severity:** minor · **Obligation:** definition · **Domain:** domain.ai_os
- **Why:** Keeps administration in the native DSH surfaces instead of adding another shell.
- **Rule ID:** `rule.design.administration_surfaces@1`
- **Source:** docs/ai-os/DESIGN.md Components and patterns

### 27. Project font aliases run --rt-font-10 to --rt-font-20

**Rule:** Project typography aliases run --rt-font-10 to --rt-font-20.

- **Classification:** typography-aliases · **Severity:** minor · **Obligation:** must · **Domain:** domain.ai_os
- **Why:** Constrains custom font sizes to the declared alias scale so typography stays tokenized.
- **Rule ID:** `rule.design.font_alias_range@1`
- **Source:** docs/ai-os/DESIGN.md Typography, spacing and radius

---

_End of AI OS DESIGN.md: 27 individually numbered rules, generated from the governance DB._
