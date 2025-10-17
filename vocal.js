// In-browser vocal remover using Web Audio API
// Method: Mid/Side processing with bass-preserve lowpass added back to center
// - Convert L/R -> Mid (L+R)/2 and Side (L-R)/2
// - Attenuate Mid across spectrum with adjustable strength
// - Preserve low frequencies of Mid via a linear-phase-ish FIR lowpass (windowed sinc)
// - Recombine to L/R and render to WAV

(function () {
  const els = {
    file: document.getElementById('file'),
    strength: document.getElementById('strength'),
    strengthVal: document.getElementById('strengthVal'),
    crossover: document.getElementById('crossover'),
    crossoverVal: document.getElementById('crossoverVal'),
    lowgain: document.getElementById('lowgain'),
    lowgainVal: document.getElementById('lowgainVal'),
    processBtn: document.getElementById('processBtn'),
    downloadBtn: document.getElementById('downloadBtn'),
    resetBtn: document.getElementById('resetBtn'),
    bar: document.getElementById('bar'),
    status: document.getElementById('status'),
    origAudio: document.getElementById('origAudio'),
    procAudio: document.getElementById('procAudio')
  };

  let audioCtx; // lazy
  let decoded; // AudioBuffer
  let processedBuffer; // AudioBuffer result
  let processedBlobUrl; // URL for download and playback

  function setStatus(text) {
    els.status.textContent = text;
  }
  function setProgress(p) {
    const clamped = Math.max(0, Math.min(1, p));
    els.bar.style.width = (clamped * 100).toFixed(1) + '%';
  }

  function fmtSec(sec) {
    if (!isFinite(sec)) return '0:00';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  }

  function resetOutput() {
    processedBuffer = null;
    if (processedBlobUrl) URL.revokeObjectURL(processedBlobUrl);
    processedBlobUrl = '';
    els.procAudio.src = '';
    els.downloadBtn.disabled = true;
    els.resetBtn.disabled = !decoded;
  }

  function enableProcess(enable) {
    els.processBtn.disabled = !enable;
    els.resetBtn.disabled = !decoded;
  }

  function updateLabels() {
    els.strengthVal.textContent = `${els.strength.value}%`;
    els.crossoverVal.textContent = `${els.crossover.value}`;
    els.lowgainVal.textContent = `${els.lowgain.value}%`;
  }

  updateLabels();
  els.strength.addEventListener('input', updateLabels);
  els.crossover.addEventListener('input', updateLabels);
  els.lowgain.addEventListener('input', updateLabels);

  els.file.addEventListener('change', async (e) => {
    resetOutput();
    const file = e.target.files && e.target.files[0];
    if (!file) {
      setStatus('Load a stereo file to begin.');
      enableProcess(false);
      return;
    }
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      setStatus('Decoding audio…');
      setProgress(0.03);
      const arrBuf = await file.arrayBuffer();
      decoded = await audioCtx.decodeAudioData(arrBuf);
      if (decoded.numberOfChannels < 2) {
        setStatus('This file is mono. Center cancellation requires stereo.');
        enableProcess(false);
        els.origAudio.src = URL.createObjectURL(file);
        return;
      }
      els.origAudio.src = URL.createObjectURL(file);
      setStatus(`Loaded ${fmtSec(decoded.duration)} • ${decoded.sampleRate} Hz • ${decoded.numberOfChannels} ch`);
      enableProcess(true);
    } catch (err) {
      console.error(err);
      setStatus('Failed to decode audio. Try another file.');
      enableProcess(false);
    }
  });

  els.resetBtn.addEventListener('click', () => {
    resetOutput();
    setProgress(0);
    setStatus('Settings reset. Ready.');
  });

  els.processBtn.addEventListener('click', async () => {
    if (!decoded) return;
    enableProcess(false);
    resetOutput();
    setProgress(0.05);
    setStatus('Processing… building filters');

    const sr = decoded.sampleRate;
    const n = decoded.length;
    const L = decoded.getChannelData(0);
    const R = decoded.getChannelData(1);

    // Parameters
    const strength = parseFloat(els.strength.value) / 100; // 0-1; 1 means full mid removal
    const cutoffHz = parseFloat(els.crossover.value);
    const lowGain = parseFloat(els.lowgain.value) / 100; // 0-2

    // Design FIR lowpass via windowed-sinc (Hann). Length adaptive to SR.
    // Aim ~ transition bandwidth 1/6 octave.
    const taps = Math.min(4096, Math.max(256, Math.round(sr / 12))); // ~83ms at 48k
    const lp = makeLowpassFIR(cutoffHz / sr, taps);

    // Convolution utility (overlap-save) for 1 channel
    const convolver = makeConvolverFIR(lp);

    // Mid/Side
    const Mid = new Float32Array(n);
    const Side = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const l = L[i], r = R[i];
      Mid[i] = 0.5 * (l + r);
      Side[i] = 0.5 * (l - r);
    }
    setProgress(0.18);

    // Filter low frequencies of Mid
    setStatus('Processing… filtering bass preserve');
    const MidLow = convolver(Mid);
    setProgress(0.48);

    // Remove center by attenuating Mid. Keep low portion added back.
    // We compute: MidOut = (1 - strength) * Mid + lowGain * MidLow
    // When strength=1, MidOut = lowGain * MidLow (highs removed from center)
    const MidOut = new Float32Array(n);
    const k = 1 - strength;
    for (let i = 0; i < n; i++) {
      MidOut[i] = k * Mid[i] + lowGain * MidLow[i];
    }
    setProgress(0.62);

    // Recombine L/R from MidOut and original Side
    // L = MidOut + Side; R = MidOut - Side
    const outL = new Float32Array(n);
    const outR = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = Side[i];
      const m = MidOut[i];
      outL[i] = m + s;
      outR[i] = m - s;
    }
    setProgress(0.74);

    // Optional soft clip to avoid overload if lowGain>1
    softClipInPlace(outL);
    softClipInPlace(outR);
    setProgress(0.8);

    // Create AudioBuffer for preview
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    processedBuffer = audioCtx.createBuffer(2, n, sr);
    processedBuffer.getChannelData(0).set(outL);
    processedBuffer.getChannelData(1).set(outR);

    // Render to WAV for download and also to preview element
    setStatus('Encoding WAV…');
    const wav = encodeWav([outL, outR], sr);
    const blob = new Blob([wav], { type: 'audio/wav' });
    processedBlobUrl = URL.createObjectURL(blob);
    els.procAudio.src = processedBlobUrl;
    els.downloadBtn.disabled = false;
    els.resetBtn.disabled = false;
    setProgress(1);
    setStatus('Done. Preview below or download WAV.');
  });

  els.downloadBtn.addEventListener('click', () => {
    if (!processedBlobUrl) return;
    const a = document.createElement('a');
    a.href = processedBlobUrl;
    a.download = 'vocal-removed.wav';
    document.body.appendChild(a);
    a.click();
    a.remove();
  });

  // --- DSP helpers ---
  function makeLowpassFIR(fc, M) {
    // fc: normalized cutoff (0..0.5), M: number of taps
    // Windowed sinc with Hann window. Linear-phase (symmetric).
    const h = new Float32Array(M);
    const mid = (M - 1) / 2;
    const twoPiFc = 2 * Math.PI * fc;
    for (let n = 0; n < M; n++) {
      const x = n - mid;
      let sinc;
      if (x === 0) {
        sinc = 2 * fc;
      } else {
        sinc = Math.sin(twoPiFc * x) / (Math.PI * x);
      }
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * n) / (M - 1))); // Hann
      h[n] = sinc * w;
    }
    // Normalize DC gain to 1.0
    let sum = 0;
    for (let i = 0; i < M; i++) sum += h[i];
    for (let i = 0; i < M; i++) h[i] /= sum || 1;
    return h;
  }

  function makeConvolverFIR(h) {
    // Overlap-save FFT conv for speed. Use radix-2 FFT via offline library-less implementation?
    // For simplicity and wide compatibility, implement direct convolution in blocks.
    // With decent JS engines, this is ok for a few minutes of audio.
    const M = h.length;
    const rev = new Float32Array(M);
    // Pre-reverse h for efficient sliding-dot
    for (let i = 0; i < M; i++) rev[i] = h[M - 1 - i];
    const block = 8192; // process in chunks

    return function convolve(x) {
      const n = x.length;
      const y = new Float32Array(n);
      const hist = new Float32Array(M - 1);
      let processed = 0;
      while (processed < n) {
        const len = Math.min(block, n - processed);
        // copy into temp with history prefix
        const tmp = new Float32Array(hist.length + len);
        tmp.set(hist, 0);
        tmp.set(x.subarray(processed, processed + len), hist.length);
        // convolution for this window
        for (let i = 0; i < len; i++) {
          let acc = 0;
          // dot product of rev and tmp slice
          for (let k = 0; k < M; k++) {
            acc += rev[k] * tmp[i + k];
          }
          y[processed + i] = acc;
        }
        // update history
        if (M - 1 > 0) {
          hist.set(tmp.subarray(len, len + (M - 1)));
        }
        processed += len;
      }
      return y;
    };
  }

  function softClipInPlace(buf) {
    for (let i = 0; i < buf.length; i++) {
      const x = buf[i];
      // tanh-like soft clip approximation
      const y = x * (27 + x * x) / (27 + 9 * x * x);
      buf[i] = Math.max(-1, Math.min(1, y));
    }
  }

  function encodeWav(channels, sampleRate) {
    const numChannels = channels.length;
    const length = channels[0].length;
    const bytesPerSample = 2;
    const blockAlign = numChannels * bytesPerSample;
    const byteRate = sampleRate * blockAlign;
    const dataSize = length * blockAlign;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    function writeString(offset, str) {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    }
    let offset = 0;
    writeString(offset, 'RIFF'); offset += 4;
    view.setUint32(offset, 36 + dataSize, true); offset += 4;
    writeString(offset, 'WAVE'); offset += 4;
    writeString(offset, 'fmt '); offset += 4;
    view.setUint32(offset, 16, true); offset += 4; // PCM chunk size
    view.setUint16(offset, 1, true); offset += 2; // PCM format
    view.setUint16(offset, numChannels, true); offset += 2;
    view.setUint32(offset, sampleRate, true); offset += 4;
    view.setUint32(offset, byteRate, true); offset += 4;
    view.setUint16(offset, blockAlign, true); offset += 2;
    view.setUint16(offset, 16, true); offset += 2; // bits per sample
    writeString(offset, 'data'); offset += 4;
    view.setUint32(offset, dataSize, true); offset += 4;

    // interleave and write PCM16
    let ptr = 44;
    for (let i = 0; i < length; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        let s = channels[ch][i];
        s = Math.max(-1, Math.min(1, s));
        view.setInt16(ptr, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
        ptr += 2;
      }
    }
    return buffer;
  }
})();

