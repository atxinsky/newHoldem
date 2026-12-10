import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveFoldableState } from './foldable';

test('resolveFoldableState enables 3D wide layout on Galaxy Z Fold8 unfolded and tabletop postures', () => {
  const unfolded = resolveFoldableState(
    {
      isAndroidApp: true,
      isFoldable: true,
      posture: 'unfolded',
      widthDp: 820,
      heightDp: 720,
      hingeTopDp: 0,
      hingeBottomDp: 0,
      hingeLeftDp: 0,
      hingeRightDp: 0,
      isSeparating: false,
    },
    { width: 820, height: 720 }
  );
  assert.equal(unfolded.prefer3D, true);
  assert.equal(unfolded.isFoldWide, true);
  assert.equal(unfolded.isCover, false);

  const tabletop = resolveFoldableState(
    {
      isAndroidApp: true,
      isFoldable: true,
      posture: 'tabletop',
      widthDp: 820,
      heightDp: 720,
      hingeTopDp: 356,
      hingeBottomDp: 364,
      hingeLeftDp: 0,
      hingeRightDp: 820,
      isSeparating: true,
    },
    { width: 820, height: 720 }
  );
  assert.equal(tabletop.prefer3D, true);
  assert.equal(tabletop.isTabletop, true);
  assert.equal(tabletop.hingeTopDp, 356);
});

test('resolveFoldableState switches cleanly to 2D on Fold8 cover screen (< 600dp)', () => {
  const cover = resolveFoldableState(
    {
      isAndroidApp: true,
      isFoldable: true,
      posture: 'cover',
      widthDp: 390,
      heightDp: 860,
      hingeTopDp: 0,
      hingeBottomDp: 0,
      hingeLeftDp: 0,
      hingeRightDp: 0,
      isSeparating: false,
    },
    { width: 390, height: 860 }
  );
  assert.equal(cover.prefer3D, false);
  assert.equal(cover.isCover, true);
  assert.equal(cover.isFoldWide, false);
});

test('resolveFoldableState web fallback handles coarse-pointer unfolded foldable and standard desktop', () => {
  const webFoldUnfolded = resolveFoldableState(null, {
    width: 680,
    height: 660,
    coarsePointer: true,
  });
  assert.equal(webFoldUnfolded.prefer3D, true);
  assert.equal(webFoldUnfolded.posture, 'unfolded');

  const webPhone = resolveFoldableState(null, {
    width: 390,
    height: 844,
    coarsePointer: true,
  });
  assert.equal(webPhone.prefer3D, false);
  assert.equal(webPhone.posture, 'cover');
});
