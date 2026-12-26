# Reshape

[Open the free browser-based editor](https://davidrajpaul.github.io/photo-reshape-web/)

Reshape is an on-device photo editor for subtle retouching and photographic colour grading. No account or upload service is required.

## Getting started

1. Open a photo, or use the sample portrait or practice drawing.
2. Choose **Retouch** for Move, Enlarge, Shrink, Smooth, Blemish or Restore. Adjust Size and Strength, and pinch to zoom.
3. Open **Filters** and pick one of seven looks: Christmas Glow, Golden Hour, Soft Portrait, Fresh, Faded Film, Cinema or Mono. Adjust Intensity from 0–100%. Choose None to remove the filter while keeping brush edits. Each filter remembers its last intensity.
4. Hold Compare to view the original. Use Undo or Redo to revisit changes.
5. Select Save and download the result or, on supported phones, use the share sheet.

The app saves at the working image size. Very large photos may be reduced if the device cannot handle them. The software fallback for browsers without WebGL 2 has a 16.7 megapixel working-size limit. Photos are edited on the device; JPEG export may retain location and other original metadata.

On supported phones, the web app can be added to the Home Screen and used offline once the app assets are cached. Real-device validation of the latest redesign is ongoing.

## Deployment

This repository contains only the static web app and its demo assets. GitHub Pages serves the root of the `main` branch. The private development repository maintains the full documentation, tests and development history. Runtime releases are synchronized from that source after verification.

Current web features include the original six retouch brushes, seven adjustable filters, a responsive interface, image comparison and undo/redo, and a Canvas software fallback.
