import { useEffect, useState } from "react";
// CV-138: restrained Crevv colors only — dark #050505 + accent #c3fe13 (+ neutrals)
export const PLAYBACK_BG = "#050505";
export const PLAYBACK_ACCENT = "#c3fe13";
export interface PlaybackStep { id: string; label: string; status?: string }
export function playbackFrameAt(stepCount: number, tick: number): number {
  if (stepCount <= 0) return -1;
  return Math.min(tick, stepCount - 1);
}
export function pickMp4Mime(isSupported: (m: string) => boolean): string | null {
  for (const m of ["video/mp4;codecs=avc1", "video/mp4"]) if (isSupported(m)) return m;
  return null;
}
// Minimal GIF89a encoder, 4-color palette, LZW
export function encodeGif(frames: Uint8Array[], w: number, h: number, delayCs = 90): Blob {
  const bytes: number[] = [];
  const push = (...b: number[]) => bytes.push(...b);
  const str = (s: string) => { for (const c of s) push(c.charCodeAt(0)); };
  str("GIF89a"); push(w & 255, w >> 8, h & 255, h >> 8, 0xf1, 0, 0);
  push(5,5,5, 195,254,19, 255,255,255, 51,51,51);
  push(0x21,0xff,11); str("NETSCAPE2.0"); push(3,1,0,0,0);
  for (const frame of frames) {
    push(0x21,0xf9,4,4,delayCs&255,delayCs>>8,0,0);
    push(0x2c,0,0,0,0,w&255,w>>8,h&255,h>>8,0,2);
    // LZW min code 2
    let dict = new Map<string,number>(); let next = 6; let codeSize = 3;
    const reset = () => { dict = new Map(); next = 6; codeSize = 3; };
    reset();
    const out: number[] = []; let cur = 0, curBits = 0;
    const emit = (code: number) => { cur |= code << curBits; curBits += codeSize; while (curBits >= 8) { out.push(cur & 255); cur >>= 8; curBits -= 8; } };
    emit(4);
    let prefix = String(frame[0]);
    for (let i = 1; i < frame.length; i++) {
      const k = frame[i]; const joined = prefix + "," + k;
      if (dict.has(joined)) { prefix = joined; continue; }
      emit(prefix.includes(",") ? dict.get(prefix)! : Number(prefix));
      if (next < 4096) { dict.set(joined, next++); if (next > (1 << codeSize) && codeSize < 12) codeSize++; }
      else { emit(4); reset(); }
      prefix = String(k);
    }
    emit(prefix.includes(",") ? dict.get(prefix)! : Number(prefix));
    emit(5);
    if (curBits > 0) out.push(cur & 255);
    for (let i = 0; i < out.length; i += 255) { const chunk = out.slice(i, i+255); push(chunk.length, ...chunk); }
    push(0);
  }
  push(0x3b);
  return new Blob([new Uint8Array(bytes)], { type: "image/gif" });
}
function drawFrame(ctx: CanvasRenderingContext2D, w: number, h: number, name: string, steps: PlaybackStep[], active: number) {
  ctx.fillStyle = PLAYBACK_BG; ctx.fillRect(0,0,w,h);
  ctx.fillStyle = PLAYBACK_ACCENT; ctx.font = "bold 28px sans-serif"; ctx.fillText("crevv", 32, 48);
  ctx.fillStyle = "#ffffff"; ctx.font = "20px sans-serif"; ctx.fillText(name.slice(0,42), 32, 82);
  steps.slice(0,8).forEach((s,i) => {
    const y = 120 + i*44; const on = i <= active;
    ctx.strokeStyle = on ? PLAYBACK_ACCENT : "#333333"; ctx.lineWidth = 2;
    ctx.strokeRect(32,y,w-64,34);
    if (on) { ctx.fillStyle = PLAYBACK_ACCENT; ctx.fillRect(32,y,6,34); }
    ctx.fillStyle = on ? "#ffffff" : "#888888"; ctx.font = "16px sans-serif";
    ctx.fillText(`${i+1}. ${s.label.slice(0,48)}${s.status ? " · "+s.status : ""}`, 52, y+22);
  });
}
function download(blob: Blob, filename: string) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
export function WorkflowPlayback({ name, steps }: { name: string; steps: PlaybackStep[] }) {
  const [tick, setTick] = useState(0); const [playing, setPlaying] = useState(false);
  const [msg, setMsg] = useState("");
  const active = playbackFrameAt(steps.length, tick);
  useEffect(() => {
    if (!playing) return;
    const t = setInterval(() => setTick((v) => { if (v >= steps.length-1) { setPlaying(false); return v; } return v+1; }), 900);
    return () => clearInterval(t);
  }, [playing, steps.length]);
  const exportGif = () => {
    const w=640,h=540,frames:Uint8Array[]=[];
    for (let f=0; f<Math.max(steps.length,1); f++) {
      const c=document.createElement("canvas"); c.width=w; c.height=h;
      const ctx=c.getContext("2d")!; drawFrame(ctx,w,h,name,steps,f);
      const img=ctx.getImageData(0,0,w,h).data; const idx=new Uint8Array(w*h);
      for (let i=0;i<w*h;i++){ const r=img[i*4],g=img[i*4+1]; idx[i]= g>180&&r>100?1:(r>180?2:(r>30?3:0)); }
      frames.push(idx);
    }
    download(encodeGif(frames,w,h), "crevv-workflow.gif"); setMsg("GIF exported");
  };
  const exportMp4 = () => {
    const mime = typeof MediaRecorder!=="undefined" ? pickMp4Mime((m)=>MediaRecorder.isTypeSupported(m)) : null;
    if (!mime) { setMsg("MP4 recording not supported in this runtime — use GIF export"); return; }
    const w=640,h=540,c=document.createElement("canvas"); c.width=w;c.height=h;
    const ctx=c.getContext("2d")!; const rec=new MediaRecorder(c.captureStream(10),{mimeType:mime});
    const chunks:Blob[]=[]; rec.ondataavailable=(e)=>chunks.push(e.data);
    rec.onstop=()=>{ download(new Blob(chunks,{type:"video/mp4"}),"crevv-workflow.mp4"); setMsg("MP4 exported"); };
    rec.start(); let f=0; drawFrame(ctx,w,h,name,steps,0);
    const t=setInterval(()=>{ f++; if(f>=steps.length){clearInterval(t);rec.stop();} else drawFrame(ctx,w,h,name,steps,f); },900);
  };
  return (
    <div className="card od-stack" data-testid="workflow-playback" style={{background:PLAYBACK_BG}}>
      <div className="od-row" style={{justifyContent:"space-between"}}>
        <strong>Run playback</strong>
        <span data-testid="playback-progress">{steps.length?`${active+1}/${steps.length}`:"0 steps"}</span>
      </div>
      <div className="od-stack">
        {steps.map((s,i)=>(
          <div key={s.id} data-testid={`playback-step-${s.id}`} data-active={i<=active?"true":"false"}
            style={{border:`1px solid ${i<=active?PLAYBACK_ACCENT:"#333"}`,borderLeft:`6px solid ${i<=active?PLAYBACK_ACCENT:"#333"}`,borderRadius:8,padding:"8px 12px",opacity:i<=active?1:0.55,transition:"all .3s"}}>
            {i+1}. {s.label}{s.status?` · ${s.status}`:""}
          </div>))}
      </div>
      <div className="od-cluster">
        <button type="button" className="pill-btn pill-sm" data-testid="playback-play" onClick={()=>{ if(tick>=steps.length-1) setTick(0); setPlaying(!playing); }}>{playing?"Pause":"Play"}</button>
        <button type="button" className="pill-btn pill-sm" data-testid="playback-replay" onClick={()=>{setTick(0);setPlaying(true);}}>Replay</button>
        <button type="button" className="pill-btn pill-sm" data-testid="playback-export-gif" onClick={exportGif}>Export GIF</button>
        <button type="button" className="pill-btn pill-sm" data-testid="playback-export-mp4" onClick={exportMp4}>Export MP4</button>
      </div>
      {msg?<div data-testid="playback-msg">{msg}</div>:null}
    </div>
  );
}
