import { useEffect, useState } from 'react';

export type FoldPosture = 'desktop' | 'cover' | 'unfolded' | 'tabletop' | 'book';

export interface NativeFoldInfo {
  isAndroidApp: boolean;
  isFoldable: boolean;
  posture: FoldPosture;
  widthDp: number;
  heightDp: number;
  hingeTopDp: number;
  hingeBottomDp: number;
  hingeLeftDp: number;
  hingeRightDp: number;
  isSeparating: boolean;
}

export interface FoldableLayoutState extends NativeFoldInfo {
  prefer3D: boolean;
  isFoldWide: boolean;
  isCover: boolean;
  isTabletop: boolean;
  isBook: boolean;
  aspect: number;
}

declare global {
  interface Window {
    __VELVET_FOLD_INFO__?: Partial<NativeFoldInfo>;
    __updateVelvetFoldState?: (info: Partial<NativeFoldInfo>) => void;
  }
}

export function resolveFoldableState(
  nativeInfo: Partial<NativeFoldInfo> | null | undefined,
  viewport: { width: number; height: number; coarsePointer?: boolean }
): FoldableLayoutState {
  const safeW = Math.max(1, Math.round(viewport.width || 390));
  const safeH = Math.max(1, Math.round(viewport.height || 844));
  const aspect = Number((safeW / safeH).toFixed(3));

  if (nativeInfo && nativeInfo.isAndroidApp) {
    const widthDp = Math.max(1, Math.round(nativeInfo.widthDp || safeW));
    const heightDp = Math.max(1, Math.round(nativeInfo.heightDp || safeH));
    const posture: FoldPosture = nativeInfo.posture ?? (widthDp >= 600 ? 'unfolded' : 'cover');
    const isTabletop = posture === 'tabletop';
    const isBook = posture === 'book';
    const isFoldWide =
      widthDp >= 600 || posture === 'unfolded' || posture === 'tabletop' || posture === 'book';
    const isCover = !isFoldWide;
    const prefer3D = isFoldWide;

    return {
      isAndroidApp: true,
      isFoldable: Boolean(nativeInfo.isFoldable || isFoldWide),
      posture,
      widthDp,
      heightDp,
      hingeTopDp: Math.max(0, Math.round(nativeInfo.hingeTopDp ?? 0)),
      hingeBottomDp: Math.max(0, Math.round(nativeInfo.hingeBottomDp ?? 0)),
      hingeLeftDp: Math.max(0, Math.round(nativeInfo.hingeLeftDp ?? 0)),
      hingeRightDp: Math.max(0, Math.round(nativeInfo.hingeRightDp ?? 0)),
      isSeparating: Boolean(nativeInfo.isSeparating),
      prefer3D,
      isFoldWide,
      isCover,
      isTabletop,
      isBook,
      aspect: Number((widthDp / heightDp).toFixed(3)),
    };
  }

  // Web / non-Android fallback:
  // - >= 768px: desktop / unfolded tablet 3D
  // - >= 600px & >= 500px tall & coarse pointer: Galaxy Z Fold unfolded inner display in mobile browser
  const isNearSquareTablet = Boolean(viewport.coarsePointer) && safeW >= 600 && safeH >= 500;
  const isDesktopWidth = safeW >= 768;
  const posture: FoldPosture = isNearSquareTablet && safeW < 960
    ? 'unfolded'
    : isDesktopWidth
      ? 'desktop'
      : 'cover';
  const prefer3D = isDesktopWidth || isNearSquareTablet;
  const isFoldWide = isNearSquareTablet || (safeW >= 600 && aspect >= 0.72 && aspect <= 1.45);

  return {
    isAndroidApp: false,
    isFoldable: isNearSquareTablet,
    posture,
    widthDp: safeW,
    heightDp: safeH,
    hingeTopDp: 0,
    hingeBottomDp: 0,
    hingeLeftDp: 0,
    hingeRightDp: 0,
    isSeparating: false,
    prefer3D,
    isFoldWide,
    isCover: !prefer3D,
    isTabletop: false,
    isBook: false,
    aspect,
  };
}

function readCurrentFoldState(): FoldableLayoutState {
  if (typeof window === 'undefined') {
    return resolveFoldableState(null, { width: 1280, height: 800, coarsePointer: false });
  }
  const coarsePointer =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  return resolveFoldableState(window.__VELVET_FOLD_INFO__, {
    width: window.innerWidth,
    height: window.innerHeight,
    coarsePointer,
  });
}

export function useFoldableLayout(): FoldableLayoutState {
  const [state, setState] = useState<FoldableLayoutState>(() => readCurrentFoldState());

  useEffect(() => {
    const sync = () => setState(readCurrentFoldState());

    window.__updateVelvetFoldState = (info: Partial<NativeFoldInfo>) => {
      window.__VELVET_FOLD_INFO__ = {
        ...(window.__VELVET_FOLD_INFO__ ?? {}),
        ...info,
      };
      window.dispatchEvent(new CustomEvent('velvet-fold-change'));
    };

    window.addEventListener('resize', sync);
    window.addEventListener('velvet-fold-change', sync);
    sync();

    return () => {
      window.removeEventListener('resize', sync);
      window.removeEventListener('velvet-fold-change', sync);
    };
  }, []);

  return state;
}
