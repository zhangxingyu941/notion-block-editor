# ICP Filing Link Design

## Scope

Add a filing link to the homepage only. It displays `皖ICP备2026023778号-1` centered at the bottom of the viewport and links to `http://beian.miit.gov.cn/`.

## Design

`src/app/page.tsx` will render the editor and a small semantic footer. The footer is fixed to the bottom center with a high stacking order so it remains visible while the full-screen editor is active. The anchor opens the official filing service in a separate tab and uses `rel="noreferrer"`.

The existing editor layouts, authentication states, and non-home routes remain unchanged.

## Verification

Add a focused component test that verifies the filing number, destination, and external-link attributes. Run the focused test and production build after implementation.
