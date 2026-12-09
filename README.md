# Gyanova — Clean Gemini-Style AI Study Assistant (Android + Web)

## What Was Fixed & Upgraded
1. **Clean Gemini-Style Interface:** Clutter-free dark feed with right-aligned question bubbles, clean structured AI answers, and a floating bottom input bar with Camera, Mic, and `+` Study Tools drawer.
2. **Android Voice (`hi-IN`) Error Fixed:** Automatically detects installed Android TTS languages and falls back cleanly (`hi-IN` → `en-IN` → `en-US`) so Hinglish notes play smoothly without throwing unavailable voice errors.
3. **Auto OCR Text Cleanup:** Strips `===== IMG_... =====` headers, pipes (`|`), and scanner symbol noise automatically during Camera/PDF scans and note display.
4. **All Study Features Built-In:**
   - **Auto-Generate Flashcards & Quick Quiz** directly from your saved notes
   - **Pocket Audio Playlist Mode** for hands-free listening
   - **Inline Speed Toggle (`0.85×` to `1.5×`)**, **Explain Simpler**, **Correct Answer**, **Daily Goals**, and **Print / PDF Export**
5. **High-Contrast Floating Toast:** Readable light-pill notifications at the top of the screen.

## How to Build the Android APK on GitHub
1. Extract `Gyanova_Pro_Clean.zip` and upload all files (including the `.github` folder) to your GitHub repository.
2. Open the **Actions** tab in GitHub and run **Build Gyanova Android APK** (or push to `main`).
3. Download the generated `Gyanova-Android-APK` artifact and install `app-debug.apk` on your phone.
