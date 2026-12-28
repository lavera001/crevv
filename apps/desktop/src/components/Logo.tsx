import { useEffect, useRef } from "react";
import { drawLogo, drawMascot, LOGO_SIZE } from "../pixels";

export function Logo() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (ref.current) drawLogo(ref.current);
  }, []);
  return (
    <canvas
      ref={ref}
      width={LOGO_SIZE}
      height={LOGO_SIZE}
      style={{ width: LOGO_SIZE, height: LOGO_SIZE }}
      role="img"
      aria-label="Crevv logo"
      data-testid="logo"
    />
  );
}

export function Mascot() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (ref.current) drawMascot(ref.current);
  }, []);
  return (
    <canvas
      ref={ref}
      width={106}
      height={106}
      style={{ width: 53, height: 53 }}
      role="img"
      aria-label="Crevv robot mascot"
      data-testid="mascot"
    />
  );
}
