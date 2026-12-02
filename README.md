# Baby Monitor

Turn an old phone into a baby camera and watch from your own phone. No app, no account: open the page on both phones, type the same family code, and pick **Camera** on the crib phone and **Parent** on yours.

- Live video and sound, phone to phone (WebRTC, encrypted)
- Cry alert with adjustable sensitivity and a 2-minute sound graph
- White noise (white, pink, deep) played on the crib phone, controlled from yours
- Several parents can watch at once
- English and Spanish labels

Nothing is recorded or stored. A public PeerJS server only introduces the phones; parents must know the family code before the camera will call them.

## Tips
- Keep the crib phone plugged in, with Auto-Lock set to Never. iOS stops the camera when the screen locks.
- Keep the phone and cable at least 1 m from the crib.
- If your viewing phone locks, sound and alerts pause until you open the page again.

## Files
- `index.html`, `style.css`, `app.js`: the app
- `peerjs.min.js`: PeerJS 1.5.4 (MIT, see `peerjs.LICENSE`)
