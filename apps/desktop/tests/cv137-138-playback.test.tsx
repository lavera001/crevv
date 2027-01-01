import { describe, it, expect, afterEach } from "vitest";
import { cleanup, click, render } from "./render-utils";
import { WorkflowPlayback, playbackFrameAt, pickMp4Mime, encodeGif, PLAYBACK_ACCENT, PLAYBACK_BG } from "../src/components/workflowPlayback";
const steps=[{id:"a",label:"Collect"},{id:"b",label:"Craft"},{id:"c",label:"Publish"}];
afterEach(()=>cleanup());
describe("CV-138 playback",()=>{
 it("frame clamps",()=>{expect(playbackFrameAt(3,9)).toBe(2);expect(playbackFrameAt(0,0)).toBe(-1);});
 it("restrained colors",()=>{expect(PLAYBACK_BG).toBe("#050505");expect(PLAYBACK_ACCENT).toBe("#c3fe13");});
 it("mp4 mime honest",()=>{expect(pickMp4Mime(()=>false)).toBeNull();expect(pickMp4Mime((m)=>m==="video/mp4")).toBe("video/mp4");});
 it("gif encoder header/trailer",async()=>{const blob=encodeGif([new Uint8Array(16),new Uint8Array(16).fill(1)],4,4);const buf=new Uint8Array(await blob.arrayBuffer());expect(String.fromCharCode(...buf.slice(0,6))).toBe("GIF89a");expect(buf[buf.length-1]).toBe(0x3b);});
 it("UI random-click seeded 50x no crash",async()=>{
   const {getByTestId}=render(<WorkflowPlayback name="Promo" steps={steps}/>);
   const ids=["playback-play","playback-replay","playback-export-mp4","playback-play"];
   let seed=42; const rnd=()=>{seed=(seed*1103515245+12345)%2147483648;return seed;};
   for(let i=0;i<50;i++){ await click(getByTestId(ids[rnd()%ids.length])); }
   expect(getByTestId("workflow-playback")).toBeTruthy();
   expect(getByTestId("playback-progress").textContent).toMatch(/\/3/);
 });
});
