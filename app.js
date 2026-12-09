import { Capacitor } from '@capacitor/core';
import { SpeechRecognition } from '@capacitor-community/speech-recognition';
import { TextToSpeech } from '@capacitor-community/text-to-speech';

const $ = id => document.getElementById(id);
const isNativeAndroid = () => Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';

const DB_NAME = 'gyanova-study-db';
const STORE = 'notes';
let db, recognition = null, listening = false, toastTimer;
let podcastActive = false, podcastIdx = 0, podcastNotes = [];

const getSettings = () => ({
  mode: localStorage.getItem('gyanova_mode') || 'notes',
  key: localStorage.getItem('gyanova_key') || '',
  model: localStorage.getItem('gyanova_model') || 'gemini-2.0-flash',
  rate: Number(localStorage.getItem('gyanova_rate') || '1.0'),
  auto: localStorage.getItem('gyanova_auto') !== 'false'
});

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

/* IndexedDB Helpers */
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(mode = 'readonly') {
  return db.transaction(STORE, mode).objectStore(STORE);
}

function allNotes() {
  return new Promise((resolve, reject) => {
    const r = tx().getAll();
    r.onsuccess = () => resolve(r.result.sort((a, b) => (b.updated || 0) - (a.updated || 0)));
    r.onerror = () => reject(r.error);
  });
}

function putNote(n) {
  return new Promise((resolve, reject) => {
    const r = tx('readwrite').put(n);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error);
  });
}

function delNote(id) {
  return new Promise((resolve, reject) => {
    const r = tx('readwrite').delete(id);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error);
  });
}

/* Smart OCR Text Cleaner (Strips raw image headers & symbol noise) */
function cleanOcrText(raw) {
  if (!raw) return '';
  return raw
    .replace(/={3,}\s*[^=
]+\.(jpg|jpeg|png|webp|pdf)\s*={3,}/gi, '')
    .replace(/^[-–—_=|•¢~`^*#]{2,}\s*$/gm, '')
    .split('
')
    .map(line => line.replace(/^[|¢\/_~`]+\s*/, '').replace(/\s*[|¢\/_~`]+$/, '').trim())
    .filter(line => {
      if (!line) return false;
      const alnum = (line.match(/[\p{L}\p{N}]/gu) || []).length;
      if (line.length <= 2 && alnum < 1) return false;
      if (line.length > 4 && alnum / line.length < 0.35) return false;
      return true;
    })
    .join('
')
    .replace(/
{3,}/g, '

')
    .trim();
}

/* Smart Multi-Language Voice Playback with Fallback (Fixes hi-IN unavailable error) */
async function speak(text, customRate = null) {
  const cleanSpeech = cleanOcrText(text).replace(/[*#•─]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleanSpeech) return;

  const preferredLang = $('language').value;
  const rate = customRate || getSettings().rate;

  if (isNativeAndroid()) {
    try {
      await TextToSpeech.stop();
      let targetLang = preferredLang;
      let supportedList = [];
      try {
        const res = await TextToSpeech.getSupportedLanguages();
        supportedList = (res.languages || []).map(c => c.toLowerCase());
      } catch {}

      if (supportedList.length > 0) {
        const prefLow = preferredLang.toLowerCase();
        if (!supportedList.includes(prefLow)) {
          const fallbackOrder = ['hi-in', 'en-in', 'en-us', 'en-gb'];
          const found = fallbackOrder.find(code => supportedList.includes(code));
          if (found) {
            targetLang = found === 'hi-in' ? 'hi-IN' : found === 'en-in' ? 'en-IN' : 'en-US';
          }
        }
      } else if (preferredLang === 'as-IN') {
        targetLang = 'hi-IN';
      }

      try {
        await TextToSpeech.speak({ text: cleanSpeech, lang: targetLang, rate, pitch: 1.0, volume: 1.0 });
        return;
      } catch {
        // Second fallback: Indian English -> US English for Hinglish Roman text
        for (const fb of ['en-IN', 'en-US']) {
          try {
            await TextToSpeech.speak({ text: cleanSpeech, lang: fb, rate, pitch: 1.0, volume: 1.0 });
            return;
          } catch {}
        }
        throw new Error('TTS engine fallback exhausted');
      }
    } catch {
      if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(cleanSpeech);
        u.lang = 'en-IN';
        u.rate = rate;
        window.speechSynthesis.speak(u);
      } else {
        toast('Enable Google Speech Services in Android Settings → Text-to-Speech.');
      }
    }
    return;
  }

  if (!('speechSynthesis' in window)) {
    toast('Audio playback not supported in this browser.');
    return;
  }

  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(cleanSpeech);
  const voices = window.speechSynthesis.getVoices();
  const matchVoice =
    voices.find(v => v.lang.toLowerCase() === preferredLang.toLowerCase()) ||
    voices.find(v => v.lang.toLowerCase() === 'hi-in') ||
    voices.find(v => v.lang.toLowerCase() === 'en-in') ||
    voices.find(v => v.lang.toLowerCase().startsWith('en'));

  if (matchVoice) {
    u.voice = matchVoice;
    u.lang = matchVoice.lang;
  } else {
    u.lang = 'en-IN';
  }
  u.rate = rate;
  window.speechSynthesis.speak(u);
}

async function stopAudio() {
  podcastActive = false;
  try {
    if (isNativeAndroid()) await TextToSpeech.stop();
    else window.speechSynthesis?.cancel();
  } catch {}
}

/* Note Search & AI Tutor */
const STOP_WORDS = new Set('what which when where why who whom whose how is are was were the a an and or of to in on for from with about explain tell me give right combination meaning define describe kya hai kaise karein'.split(' '));

function keywords(q) {
  return [...new Set(
    q.toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter(w => w.length > 2 && !STOP_WORDS.has(w))
  )];
}

async function findNotes(q) {
  const ns = await allNotes();
  const words = keywords(q);
  if (!words.length) return [];

  return ns.map(n => {
    const title = (n.title || '').toLowerCase();
    const content = cleanOcrText(n.content || '').toLowerCase();
    const titleWords = keywords(title);
    const contentWords = keywords(content);
    let matched = 0, score = 0;

    for (const w of words) {
      const inTitle = titleWords.some(tw => tw.includes(w) || w.includes(tw));
      const inContent = contentWords.some(cw => cw.includes(w) || w.includes(cw));
      if (inTitle || inContent) matched++;
      if (inTitle) score += 4;
      if (inContent) score += Math.min(3, content.split(w).length - 1);
    }
    const coverage = matched / words.length;
    return { ...n, cleanContent: cleanOcrText(n.content || ''), score: score * coverage, coverage, matched };
  })
    .filter(n => n.matched > 0 && n.coverage >= 0.4)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
}

async function askAI(q, context, simplify = false) {
  const s = getSettings();
  if (!s.key) throw new Error('Add your free Gemini API key in Settings to use Online AI.');
  const langLabel = $('language').selectedOptions[0].text;
  const styleRule = simplify
    ? 'Explain in ultra-simple, easy-to-remember Hinglish points with a real shop-floor or daily life example.'
    : 'Use clean headings and numbered bullet points. Keep explanations clear, practical, and accurate.';

  const prompt = `You are Gyanova, a smart study tutor. Answer in ${langLabel}. ${styleRule} Prefer the student's study notes below; if notes don't cover everything, add clear general explanation.

STUDY NOTES:
${context || '(No matching notes found)'}

QUESTION:
${q}`;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(s.model)}:generateContent?key=${encodeURIComponent(s.key)}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.35, maxOutputTokens: 1300 }
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `AI error (${res.status})`);
  const answer = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('
').trim();
  if (!answer) throw new Error('Empty response from AI.');
  return answer;
}

/* Render Gemini-Style Chat Bubbles & Audio Card */
function appendMessagePair(questionText, answerText, sourceLabel, rawContext = '') {
  $('welcomeState').classList.add('hidden');
  const container = $('messagesContainer');

  const userDiv = document.createElement('div');
  userDiv.className = 'msg-user';
  userDiv.textContent = questionText;
  container.appendChild(userDiv);

  const aiDiv = document.createElement('div');
  aiDiv.className = 'msg-ai';

  let currentRate = getSettings().rate;
  let activeText = answerText;

  aiDiv.innerHTML = `
    <div class="msg-ai-header">
      <span class="ai-sparkle">✦</span>
      <strong>Gyanova</strong>
      <span class="source-chip">${sourceLabel}</span>
    </div>
    <div class="msg-ai-body"></div>
    <div class="audio-bar">
      <button class="audio-play-btn" title="Listen / Stop">▶</button>
      <div class="audio-meta">
        <div class="audio-title">Listen to Answer</div>
        <div class="audio-sub">${$('language').selectedOptions[0].text} • Auto-Fallback</div>
      </div>
      <button class="speed-pill">${currentRate}×</button>
    </div>
    <div class="msg-actions">
      <button class="action-pill act-copy">Copy</button>
      <button class="action-pill act-save">Save Note</button>
      <button class="action-pill act-simple">Explain Simpler</button>
      <button class="action-pill act-correct">Correct</button>
    </div>
    <div class="inline-correct-box hidden">
      <textarea class="clean-textarea corr-input" rows="4"></textarea>
      <div class="review-actions">
        <button class="btn-primary small corr-save">Save Correction</button>
        <button class="btn-secondary small corr-cancel">Cancel</button>
      </div>
    </div>
  `;

  const bodyEl = aiDiv.querySelector('.msg-ai-body');
  bodyEl.textContent = activeText;

  const playBtn = aiDiv.querySelector('.audio-play-btn');
  const speedBtn = aiDiv.querySelector('.speed-pill');
  const speeds = [0.85, 1.0, 1.25, 1.5];
  let playing = false;

  playBtn.onclick = async () => {
    if (playing) {
      await stopAudio();
      playing = false;
      playBtn.textContent = '▶';
    } else {
      playing = true;
      playBtn.textContent = '■';
      await speak(activeText, currentRate);
    }
  };

  speedBtn.onclick = () => {
    const idx = (speeds.indexOf(currentRate) + 1) % speeds.length;
    currentRate = speeds[idx];
    speedBtn.textContent = currentRate + '×';
    if (playing) speak(activeText, currentRate);
  };

  aiDiv.querySelector('.act-copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(activeText);
      toast('Copied to clipboard');
    } catch {
      toast('Copy unavailable');
    }
  };

  aiDiv.querySelector('.act-save').onclick = () => {
    openEditor({ title: questionText.slice(0, 80) || 'Study Note', content: activeText });
  };

  aiDiv.querySelector('.act-simple').onclick = async () => {
    const s = getSettings();
    if (s.mode === 'gemini' && s.key) {
      toast('Simplifying explanation…');
      try {
        const simple = await askAI(questionText, rawContext || activeText, true);
        activeText = simple;
        bodyEl.textContent = simple;
        if (getSettings().auto) speak(simple, currentRate);
      } catch (e) {
        toast(e.message);
      }
    } else {
      // Offline bullet cleanup
      const lines = activeText.split('
').filter(Boolean).map((l, i) => `${i + 1}. ${l}`);
      activeText = lines.join('
');
      bodyEl.textContent = activeText;
      toast('Formatted into clean numbered points');
    }
  };

  const corrBox = aiDiv.querySelector('.inline-correct-box');
  const corrInput = aiDiv.querySelector('.corr-input');
  aiDiv.querySelector('.act-correct').onclick = () => {
    corrInput.value = activeText;
    corrBox.classList.toggle('hidden');
  };
  aiDiv.querySelector('.corr-cancel').onclick = () => corrBox.classList.add('hidden');
  aiDiv.querySelector('.corr-save').onclick = async () => {
    const fixed = cleanOcrText(corrInput.value);
    if (!fixed) return toast('Enter corrected text first');
    await putNote({
      id: crypto.randomUUID(),
      title: 'Verified: ' + questionText.slice(0, 80),
      content: fixed,
      updated: Date.now()
    });
    activeText = fixed;
    bodyEl.textContent = fixed;
    corrBox.classList.add('hidden');
    await updateNoteBadge();
    toast('Correction saved to Notes');
  };

  container.appendChild(aiDiv);
  $('chatFeed').scrollTop = $('chatFeed').scrollHeight;
  return { playBtn, activeText };
}

async function handleAsk(overrideQuery = null) {
  const q = (overrideQuery ?? $('question').value).trim();
  if (!q) return toast('Type or speak a question first');

  $('question').value = '';
  $('question').style.height = 'auto';
  $('askBtn').disabled = true;

  try {
    const matches = await findNotes(q);
    const context = matches.map(n => `[${n.title}]
${n.cleanContent}`).join('

');
    const settings = getSettings();
    let answer = '', source = 'Notes';

    if (settings.mode === 'gemini') {
      try {
        answer = await askAI(q, context, false);
        source = matches.length ? 'Gemini AI + Notes' : 'Gemini AI';
      } catch (e) {
        if (matches.length) {
          answer = matches.map(n => `${n.title}

${n.cleanContent}`).join('

──────────

');
          source = 'Saved Notes (Offline)';
        } else {
          answer = `Online AI error: ${e.message}

Tip: Switch to "Smart Offline Notes" in Settings or check your Gemini API key.`;
          source = 'Offline Notice';
        }
      }
    } else if (matches.length) {
      answer = matches.map(n => `${n.title}

${n.cleanContent}`).join('

──────────

');
      source = `Matched Note (${matches.length})`;
    } else {
      answer = 'No matching note found for this topic yet.

• Tap the Camera icon below to scan a book page or note.
• Or enable Online Gemini AI in Settings for general answers.';
      source = 'No Match Yet';
    }

    appendMessagePair(q, answer, source, context);
    if (settings.auto) speak(answer);
  } catch (e) {
    toast(e.message);
  } finally {
    $('askBtn').disabled = false;
  }
}

$('askBtn').onclick = () => handleAsk();
$('question').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    handleAsk();
  }
});
$('question').addEventListener('input', function () {
  this.style.height = 'auto';
  this.style.height = Math.min(this.scrollHeight, 110) + 'px';
});

/* Voice Recognition (Native Android + Web Speech) */
function setMicUI(active, msg = '') {
  listening = active;
  $('mic').classList.toggle('listening', active);
  $('micStatusBar').classList.toggle('hidden', !active);
  if (msg) $('micStatus').textContent = msg;
}

$('mic').onclick = async () => {
  if (listening) {
    try {
      if (isNativeAndroid()) await SpeechRecognition.stop();
      else recognition?.stop();
    } catch {}
    setMicUI(false);
    return;
  }

  setMicUI(true, 'Listening… speak your question');
  try {
    let transcript = '';
    if (isNativeAndroid()) {
      const perm = await SpeechRecognition.requestPermissions();
      if (perm.speechRecognition !== 'granted') {
        setMicUI(false);
        return toast('Allow Microphone permission in Android Settings → Apps → Gyanova');
      }
      transcript = await new Promise(async (resolve, reject) => {
        let latest = '', done = false, pHandle = null, sHandle = null;
        const finish = val => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          pHandle?.remove();
          sHandle?.remove();
          resolve(val || '');
        };
        const timer = setTimeout(() => finish(latest), 40000);
        try {
          pHandle = await SpeechRecognition.addListener('partialResults', ev => {
            const m = (ev.matches || [])[0];
            if (m) {
              latest = m;
              $('micStatus').textContent = m;
            }
          });
          sHandle = await SpeechRecognition.addListener('listeningState', ev => {
            if (ev.status === 'stopped') finish(latest);
          });
          await SpeechRecognition.start({
            language: $('language').value,
            maxResults: 1,
            prompt: 'Ask Gyanova',
            popup: true,
            partialResults: true
          });
        } catch (err) {
          clearTimeout(timer);
          pHandle?.remove();
          sHandle?.remove();
          reject(err);
        }
      });
    } else {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) {
        setMicUI(false);
        return toast('Voice input not supported in this browser');
      }
      recognition = new SR();
      recognition.lang = $('language').value;
      recognition.interimResults = false;
      transcript = await new Promise((resolve, reject) => {
        recognition.onresult = e => resolve(e.results?.[0]?.[0]?.transcript || '');
        recognition.onerror = e => reject(new Error(e.error || 'Mic error'));
        recognition.onend = () => setMicUI(false);
        recognition.start();
      });
    }

    setMicUI(false);
    if (transcript.trim()) {
      await handleAsk(transcript.trim());
    } else {
      toast('No speech detected. Try again.');
    }
  } catch (e) {
    setMicUI(false);
    toast('Mic error: ' + (e.message || 'Try again'));
  }
};

/* OCR & PDF Scanning with Auto-Cleanup */
function setProgress(pct, text) {
  $('scanProgress').classList.remove('hidden');
  $('progressBar').style.width = Math.round(pct * 100) + '%';
  $('scanStatus').textContent = text;
}

async function ocrImage(file) {
  if (!window.Tesseract) throw new Error('OCR engine loading… check internet connection.');
  const res = await Tesseract.recognize(file, 'eng+hin', {
    logger: m => {
      if (m.status === 'recognizing text') {
        setProgress(m.progress, `Scanning text… ${Math.round(m.progress * 100)}%`);
      }
    }
  });
  return cleanOcrText(res.data.text || '');
}

async function pdfText(file) {
  if (!window.pdfjsLib) throw new Error('PDF reader loading… check internet connection.');
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
  let out = '';
  for (let p = 1; p <= pdf.numPages; p++) {
    setProgress(p / pdf.numPages, `Reading PDF page ${p} of ${pdf.numPages}…`);
    const page = await pdf.getPage(p);
    const tc = await page.getTextContent();
    let text = tc.items.map(i => i.str).join(' ').trim();
    if (!text) {
      const viewport = page.getViewport({ scale: 2 });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      const blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
      text = await ocrImage(blob);
    }
    const cleaned = cleanOcrText(text);
    if (cleaned) out += `

[Page ${p}]
${cleaned}`;
  }
  return out.trim();
}

async function processFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  $('welcomeState').classList.add('hidden');
  if (!$('importTitle').value) {
    $('importTitle').value = files[0].name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
  }
  let combined = $('importText').value.trim();

  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      setProgress(i / files.length, `Processing ${i + 1}/${files.length}: ${f.name}`);
      let text = '';
      if (f.type.startsWith('image/')) text = await ocrImage(f);
      else if (f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')) text = await pdfText(f);
      else if (f.type.startsWith('text/') || /\.(txt|md)$/i.test(f.name)) text = cleanOcrText(await f.text());
      else throw new Error('Unsupported file: ' + f.name);

      if (text) combined += (combined ? '

' : '') + text;
    }
    $('importText').value = combined;
    $('scanProgress').classList.add('hidden');
    $('ocrReviewCard').classList.remove('hidden');
    toast('Text extracted & cleaned!');
  } catch (e) {
    $('scanProgress').classList.add('hidden');
    toast('Scan failed: ' + e.message);
  }
}

$('cameraFiles').onchange = e => processFiles(e.target.files);
$('galleryFiles').onchange = e => processFiles(e.target.files);
$('quickCamBtn').onclick = () => $('cameraFiles').click();

$('clearImport').onclick = () => {
  $('ocrReviewCard').classList.add('hidden');
  $('importTitle').value = '';
  $('importText').value = '';
  $('cameraFiles').value = '';
  $('galleryFiles').value = '';
};

async function saveScannedNote(andExplain = false) {
  const title = $('importTitle').value.trim() || 'Scanned Study Note';
  const content = cleanOcrText($('importText').value);
  if (!content) return toast('No text to save');
  await putNote({ id: crypto.randomUUID(), title, content, updated: Date.now() });
  $('clearImport').click();
  await updateNoteBadge();
  toast('Saved to My Notes');
  if (andExplain) {
    await handleAsk(`Explain ${title} clearly`);
  }
}

$('saveImported').onclick = () => saveScannedNote(false);
$('saveAndAskImported').onclick = () => saveScannedNote(true);

/* Plus Tools Drawer & Suggestion Chips */
$('plusToolsBtn').onclick = e => {
  e.stopPropagation();
  $('toolsDrawer').classList.toggle('hidden');
};
document.addEventListener('click', e => {
  if (!$('toolsDrawer').contains(e.target) && e.target !== $('plusToolsBtn')) {
    $('toolsDrawer').classList.add('hidden');
  }
});

function triggerToolAction(action) {
  $('toolsDrawer').classList.add('hidden');
  if (action === 'scan-camera') $('cameraFiles').click();
  else if (action === 'scan-gallery') $('galleryFiles').click();
  else if (action === 'open-practice') { renderFlash(); renderQuiz(); $('practiceDialog').showModal(); }
  else if (action === 'open-podcast') { openPodcastModal(); }
  else if (action === 'open-planner') { renderGoals(); $('plannerDialog').showModal(); }
  else if (action === 'export-pdf') { window.print(); }
}

document.querySelectorAll('[data-action]').forEach(el => {
  el.addEventListener('click', () => triggerToolAction(el.dataset.action));
});

document.querySelectorAll('[data-close]').forEach(btn => {
  btn.addEventListener('click', () => $(btn.dataset.close)?.close());
});

/* Notes Library Drawer */
async function updateNoteBadge() {
  const ns = await allNotes();
  $('headerNoteCount').textContent = ns.length;
  $('noteCountText').textContent = `${ns.length} note(s) saved offline`;
}

async function renderNotesLibrary() {
  const notes = await allNotes();
  await updateNoteBadge();
  const q = $('noteSearch').value.toLowerCase();
  const filtered = notes.filter(n => (n.title + ' ' + n.content).toLowerCase().includes(q));
  const list = $('notesList');
  list.innerHTML = '';

  if (!filtered.length) {
    list.innerHTML = '<div style="text-align:center;padding:24px;color:var(--text-secondary)">No saved notes yet. Scan a page or tap + New.</div>';
    return;
  }

  filtered.forEach(n => {
    const clean = cleanOcrText(n.content);
    const row = document.createElement('div');
    row.className = 'note-row';
    row.innerHTML = `
      <h4>${n.title}</h4>
      <p>${clean}</p>
      <div class="note-row-btns">
        <button class="btn-primary small act-ask-note">Ask / Explain</button>
        <button class="btn-secondary small act-listen-note">▶ Listen</button>
        <button class="btn-secondary small act-edit-note">Edit</button>
        <button class="btn-secondary small act-del-note">Delete</button>
      </div>
    `;
    row.querySelector('.act-ask-note').onclick = () => {
      $('libraryDialog').close();
      handleAsk(`Explain ${n.title}`);
    };
    row.querySelector('.act-listen-note').onclick = () => {
      speak(`${n.title}. ${clean}`);
      toast('Playing note audio…');
    };
    row.querySelector('.act-edit-note').onclick = () => {
      $('libraryDialog').close();
      openEditor(n);
    };
    row.querySelector('.act-del-note').onclick = async () => {
      if (confirm('Delete this note?')) {
        await delNote(n.id);
        renderNotesLibrary();
        toast('Note deleted');
      }
    };
    list.appendChild(row);
  });
}

$('openLibraryBtn').onclick = () => {
  renderNotesLibrary();
  $('libraryDialog').showModal();
};
$('noteSearch').oninput = renderNotesLibrary;

function openEditor(note = {}) {
  $('editHeading').textContent = note.id ? 'Edit Note' : 'New Note';
  $('editId').value = note.id || '';
  $('editTitle').value = note.title || '';
  $('editContent').value = cleanOcrText(note.content || '');
  $('editDialog').showModal();
}

$('newNote').onclick = () => {
  $('libraryDialog').close();
  openEditor();
};

$('saveNote').onclick = async e => {
  e.preventDefault();
  const title = $('editTitle').value.trim();
  const content = cleanOcrText($('editContent').value);
  if (!title || !content) return toast('Enter title and content');
  await putNote({ id: $('editId').value || crypto.randomUUID(), title, content, updated: Date.now() });
  $('editDialog').close();
  await updateNoteBadge();
  toast('Note saved');
};

$('exportBtn').onclick = async () => {
  const data = await allNotes();
  const blob = new Blob([JSON.stringify({ app: 'Gyanova', exportedAt: new Date().toISOString(), notes: data }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'gyanova-notes-backup.json';
  a.click();
  toast('Backup downloaded');
};

$('importBackup').onchange = async e => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!Array.isArray(data.notes)) throw new Error('Invalid JSON');
    for (const n of data.notes) {
      if (n.title && n.content) {
        await putNote({ id: n.id || crypto.randomUUID(), title: n.title, content: cleanOcrText(n.content), updated: Date.now() });
      }
    }
    renderNotesLibrary();
    toast('Notes restored!');
  } catch (err) {
    toast('Import error: ' + err.message);
  }
  e.target.value = '';
};

/* Active Recall Studio (Auto-Generate Flashcards & Quiz from Saved Notes) */
const readLocal = (k, fb = []) => { try { return JSON.parse(localStorage.getItem('gyanova_' + k) || JSON.stringify(fb)); } catch { return fb; } };
const writeLocal = (k, v) => localStorage.setItem('gyanova_' + k, JSON.stringify(v));

let flashcards = readLocal('flashcards');
let flashIdx = 0, flashBack = false;
let quizItems = readLocal('quiz_items');
let quizIdx = 0, quizChoice = -1;

document.querySelectorAll('.seg-btn').forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll('.seg-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.sub-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    $('sub-' + btn.dataset.sub).classList.add('active');
  };
});

function renderFlash() {
  if (!flashcards.length) {
    $('flashSideTag').textContent = 'READY';
    $('flashFace').textContent = 'Tap "Auto-Create Cards from Notes" above to build cards automatically.';
    $('flashCount').textContent = '0 / 0';
    return;
  }
  const c = flashcards[flashIdx];
  $('flashSideTag').textContent = flashBack ? 'ANSWER' : 'QUESTION';
  $('flashFace').textContent = flashBack ? c.back : c.front;
  $('flashCount').textContent = `${flashIdx + 1} / ${flashcards.length}`;
}

$('flashFlipArea').onclick = () => {
  if (!flashcards.length) return;
  flashBack = !flashBack;
  renderFlash();
};
$('prevFlash').onclick = () => {
  if (!flashcards.length) return;
  flashIdx = (flashIdx - 1 + flashcards.length) % flashcards.length;
  flashBack = false;
  renderFlash();
};
$('nextFlash').onclick = () => {
  if (!flashcards.length) return;
  flashIdx = (flashIdx + 1) % flashcards.length;
  flashBack = false;
  renderFlash();
};

$('addFlash').onclick = () => {
  const front = $('flashFront').value.trim();
  const back = $('flashBack').value.trim();
  if (!front || !back) return toast('Enter both question and answer');
  flashcards.push({ front, back });
  writeLocal('flashcards', flashcards);
  $('flashFront').value = '';
  $('flashBack').value = '';
  flashIdx = flashcards.length - 1;
  flashBack = false;
  renderFlash();
  toast('Flashcard added');
};

$('autoGenFlash').onclick = async () => {
  const notes = await allNotes();
  if (!notes.length) return toast('Save or scan at least 1 note first!');
  let created = 0;
  notes.forEach(n => {
    const lines = cleanOcrText(n.content).split('
').filter(l => l.includes(':') && l.length > 10);
    lines.slice(0, 5).forEach(line => {
      const [term, ...rest] = line.split(':');
      const ans = rest.join(':').trim();
      if (term.trim().length > 2 && ans.length > 3) {
        flashcards.push({ front: `What is ${term.trim()}? (${n.title})`, back: ans });
        created++;
      }
    });
    if (created === 0) {
      flashcards.push({ front: `Key points of: ${n.title}`, back: cleanOcrText(n.content).slice(0, 220) });
      created++;
    }
  });
  writeLocal('flashcards', flashcards);
  flashIdx = Math.max(0, flashcards.length - created);
  flashBack = false;
  renderFlash();
  toast(`Generated ${created} flashcards from your notes!`);
};

function renderQuiz() {
  if (!quizItems.length) {
    $('quizPrompt').textContent = 'Tap "Auto-Generate Quiz from Notes" above to start a quick test.';
    $('quizOptions').innerHTML = '';
    $('quizFeedback').textContent = '';
    return;
  }
  const q = quizItems[quizIdx];
  $('quizPrompt').textContent = `Q${quizIdx + 1}/${quizItems.length}: ${q.question}`;
  $('quizOptions').innerHTML = '';
  q.options.forEach((opt, i) => {
    const b = document.createElement('button');
    b.className = 'quiz-opt' + (quizChoice === i ? ' selected' : '');
    b.textContent = `${String.fromCharCode(65 + i)}. ${opt}`;
    b.onclick = () => { quizChoice = i; renderQuiz(); };
    $('quizOptions').appendChild(b);
  });
  $('quizFeedback').textContent = '';
}

$('addQuiz').onclick = () => {
  const question = $('quizQuestion').value.trim();
  const options = [$('quizA').value.trim(), $('quizB').value.trim(), $('quizC').value.trim()];
  if (!question || options.some(o => !o)) return toast('Fill question and all 3 options');
  quizItems.push({ question, options, correct: Number($('quizCorrect').value) });
  writeLocal('quiz_items', quizItems);
  $('quizQuestion').value = ''; $('quizA').value = ''; $('quizB').value = ''; $('quizC').value = '';
  quizIdx = quizItems.length - 1; quizChoice = -1;
  renderQuiz();
  toast('Quiz question added');
};

$('checkQuiz').onclick = () => {
  if (!quizItems.length || quizChoice < 0) return toast('Select an option first');
  const q = quizItems[quizIdx];
  const ok = quizChoice === q.correct;
  $('quizFeedback').textContent = ok ? '✓ Correct!' : `✕ Correct answer: ${q.options[q.correct]}`;
  $('quizFeedback').style.color = ok ? 'var(--success)' : 'var(--danger)';
};

$('nextQuiz').onclick = () => {
  if (!quizItems.length) return;
  quizIdx = (quizIdx + 1) % quizItems.length;
  quizChoice = -1;
  renderQuiz();
};

$('autoGenQuiz').onclick = async () => {
  const notes = await allNotes();
  if (!notes.length) return toast('Save or scan notes first!');
  const pairs = [];
  notes.forEach(n => {
    cleanOcrText(n.content).split('
').forEach(line => {
      if (line.includes(':')) {
        const [k, ...v] = line.split(':');
        if (k.trim().length > 2 && v.join(':').trim().length > 4) {
          pairs.push({ term: k.trim(), def: v.join(':').trim(), source: n.title });
        }
      }
    });
  });

  if (pairs.length < 2) {
    return toast('Add notes with "Term: Explanation" lines to auto-generate MCQs.');
  }

  let added = 0;
  pairs.slice(0, 6).forEach((p, idx) => {
    const distractors = pairs.filter((_, j) => j !== idx).map(x => x.def).slice(0, 2);
    while (distractors.length < 2) distractors.push('None of the above');
    const opts = [p.def, distractors[0], distractors[1]];
    quizItems.push({ question: `According to "${p.source}", what is ${p.term}?`, options: opts, correct: 0 });
    added++;
  });
  writeLocal('quiz_items', quizItems);
  quizIdx = Math.max(0, quizItems.length - added);
  quizChoice = -1;
  renderQuiz();
  toast(`Created ${added} quiz questions!`);
};

/* Pocket Audio Playlist Mode */
async function openPodcastModal() {
  podcastNotes = await allNotes();
  const list = $('podcastList');
  list.innerHTML = '';
  if (!podcastNotes.length) {
    list.innerHTML = '<div style="text-align:center;padding:20px;color:var(--text-secondary)">Save some notes first to listen in Pocket Audio Mode.</div>';
  } else {
    podcastNotes.forEach((n, i) => {
      const div = document.createElement('div');
      div.className = 'note-row';
      div.innerHTML = `<h4>${i + 1}. ${n.title}</h4><p>${cleanOcrText(n.content).slice(0, 90)}…</p>`;
      div.onclick = () => playPodcastTrack(i);
      list.appendChild(div);
    });
  }
  $('podcastDialog').showModal();
}

async function playPodcastTrack(idx) {
  if (!podcastNotes.length) return toast('No saved notes to play');
  podcastIdx = (idx + podcastNotes.length) % podcastNotes.length;
  podcastActive = true;
  const note = podcastNotes[podcastIdx];
  $('podcastNowTitle').textContent = `Playing (${podcastIdx + 1}/${podcastNotes.length}): ${note.title}`;
  await speak(`${note.title}. ${cleanOcrText(note.content)}`);
}

$('podPlayAll').onclick = () => playPodcastTrack(podcastIdx);
$('podStop').onclick = async () => {
  await stopAudio();
  $('podcastNowTitle').textContent = 'Playback stopped';
};
$('podNext').onclick = () => playPodcastTrack(podcastIdx + 1);
$('podPrev').onclick = () => playPodcastTrack(podcastIdx - 1);

/* Study Goals */
let goals = readLocal('study_goals');
function renderGoals() {
  const list = $('goalList');
  list.innerHTML = '';
  goals.forEach((g, i) => {
    const row = document.createElement('div');
    row.className = 'goal-item';
    row.innerHTML = `
      <input type="checkbox" ${g.done ? 'checked' : ''}>
      <span class="${g.done ? 'done' : ''}">${g.text}</span>
      <button class="text-btn">✕</button>
    `;
    row.querySelector('input').onchange = e => {
      goals[i].done = e.target.checked;
      writeLocal('study_goals', goals);
      renderGoals();
    };
    row.querySelector('button').onclick = () => {
      goals.splice(i, 1);
      writeLocal('study_goals', goals);
      renderGoals();
    };
    list.appendChild(row);
  });
  const done = goals.filter(g => g.done).length;
  $('goalCount').textContent = `${done}/${goals.length} completed`;
}

$('addGoal').onclick = () => {
  const text = $('goalInput').value.trim();
  if (!text) return;
  goals.push({ text, done: false });
  writeLocal('study_goals', goals);
  $('goalInput').value = '';
  renderGoals();
};

/* Settings */
function syncSettingsUI() {
  const s = getSettings();
  $('aiMode').value = s.mode;
  $('apiKey').value = s.key;
  $('modelName').value = s.model;
  $('speechRate').value = s.rate;
  $('rateOut').textContent = s.rate + '×';
  $('autoSpeak').checked = s.auto;
  $('aiSettings').classList.toggle('hidden', s.mode !== 'gemini');
  $('modeBadge').textContent = s.mode === 'gemini' ? 'Gemini AI + Notes' : 'Offline Notes Mode';
}

$('settingsOpen').onclick = () => {
  syncSettingsUI();
  $('settingsDialog').showModal();
};
$('aiMode').onchange = () => $('aiSettings').classList.toggle('hidden', $('aiMode').value !== 'gemini');
$('speechRate').oninput = () => $('rateOut').textContent = $('speechRate').value + '×';

$('saveSettings').onclick = e => {
  e.preventDefault();
  localStorage.setItem('gyanova_mode', $('aiMode').value);
  localStorage.setItem('gyanova_key', $('apiKey').value.trim());
  localStorage.setItem('gyanova_model', $('modelName').value.trim() || 'gemini-2.0-flash');
  localStorage.setItem('gyanova_rate', $('speechRate').value);
  localStorage.setItem('gyanova_auto', $('autoSpeak').checked);
  syncSettingsUI();
  $('settingsDialog').close();
  toast('Settings saved');
};

if ('serviceWorker' in navigator && location.protocol.startsWith('http') && !isNativeAndroid()) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}

(async () => {
  try {
    db = await openDB();
    await updateNoteBadge();
    syncSettingsUI();
  } catch (e) {
    toast('Storage error: ' + e.message);
  }
})();
