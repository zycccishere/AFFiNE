import { cssVarV2 } from '@toeverything/theme/v2';
import { style } from '@vanilla-extract/css';

export const header = style({
  width: '100%',
  height: '100%',
  display: 'flex',
  alignItems: 'center',
  padding: '0 24px',
  fontSize: 15,
  fontWeight: 600,
  color: cssVarV2.text.primary,
});

export const body = style({
  width: '100%',
  height: '100%',
  overflow: 'auto',
  borderTop: `0.5px solid ${cssVarV2.layer.insideBorder.border}`,
});

export const content = style({
  width: '100%',
  maxWidth: 920,
  margin: '0 auto',
  padding: '32px 48px 80px',
});

export const title = style({
  margin: 0,
  fontSize: 32,
  lineHeight: '40px',
  fontWeight: 700,
  color: cssVarV2.text.primary,
});

export const subtitle = style({
  marginTop: 6,
  color: cssVarV2.text.tertiary,
  fontSize: 14,
});

export const toolbar = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 12,
  marginTop: 24,
  marginBottom: 10,
});

export const tabs = style({
  display: 'flex',
  padding: 3,
  gap: 2,
  borderRadius: 8,
  background: cssVarV2.layer.background.secondary,
});

export const tab = style({
  border: 0,
  borderRadius: 6,
  background: 'transparent',
  color: cssVarV2.text.secondary,
  padding: '6px 12px',
  cursor: 'pointer',
  fontSize: 13,
  selectors: {
    '&[data-active="true"]': {
      color: cssVarV2.text.primary,
      background: cssVarV2.layer.background.primary,
    },
  },
});

export const search = style({
  flex: 1,
  minWidth: 160,
});

export const viewToolbar = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
  minHeight: 38,
  marginBottom: 16,
});

export const viewLabel = style({
  color: cssVarV2.text.tertiary,
  fontSize: 12,
  fontWeight: 500,
});

export const viewCount = style({
  marginLeft: 'auto',
  color: cssVarV2.text.tertiary,
  fontSize: 12,
  fontVariantNumeric: 'tabular-nums',
});

export const banner = style({
  borderRadius: 8,
  padding: '10px 12px',
  marginBottom: 14,
  fontSize: 13,
  lineHeight: '20px',
  color: cssVarV2.text.secondary,
  background: cssVarV2.layer.background.secondary,
  border: `1px solid ${cssVarV2.layer.insideBorder.border}`,
});

export const list = style({
  display: 'flex',
  flexDirection: 'column',
  border: `1px solid ${cssVarV2.layer.insideBorder.border}`,
  borderRadius: 10,
  overflow: 'hidden',
});

export const groups = style({
  display: 'flex',
  flexDirection: 'column',
  gap: 22,
});

export const group = style({
  minWidth: 0,
});

export const groupHeader = style({
  display: 'flex',
  alignItems: 'center',
  minHeight: 28,
  gap: 8,
  padding: '0 4px 7px',
});

export const groupTitle = style({
  margin: 0,
  color: cssVarV2.text.primary,
  fontSize: 14,
  lineHeight: '20px',
  fontWeight: 600,
});

export const groupCount = style({
  color: cssVarV2.text.tertiary,
  fontSize: 12,
  lineHeight: '18px',
});

export const tagDot = style({
  width: 8,
  height: 8,
  borderRadius: '50%',
  flexShrink: 0,
});

export const row = style({
  display: 'flex',
  alignItems: 'flex-start',
  gap: 12,
  width: '100%',
  padding: '12px 14px',
  borderBottom: `1px solid ${cssVarV2.layer.insideBorder.border}`,
  background: cssVarV2.layer.background.primary,
  selectors: {
    '&:last-child': { borderBottom: 0 },
    '&:hover': { background: cssVarV2.layer.background.hoverOverlay },
  },
});

export const checkbox = style({
  marginTop: 2,
  flexShrink: 0,
});

export const rowContent = style({
  minWidth: 0,
  flex: 1,
  border: 0,
  padding: 0,
  background: 'transparent',
  textAlign: 'left',
  cursor: 'pointer',
});

export const rowProperties = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  flexWrap: 'wrap',
  gap: 6,
  maxWidth: '45%',
  flexShrink: 0,
});

export const todoText = style({
  minWidth: 0,
  color: cssVarV2.text.primary,
  fontSize: 14,
  lineHeight: '20px',
  wordBreak: 'break-word',
  selectors: {
    '&[data-checked="true"]': {
      color: cssVarV2.text.tertiary,
      textDecoration: 'line-through',
    },
  },
});

export const todoLine = style({
  display: 'flex',
  alignItems: 'baseline',
  justifyContent: 'space-between',
  gap: 12,
});

export const propertyButton = style({
  border: 0,
  borderRadius: 6,
  padding: '3px 7px',
  background: cssVarV2.layer.background.secondary,
  color: cssVarV2.text.tertiary,
  fontSize: 12,
  lineHeight: '18px',
  fontVariantNumeric: 'tabular-nums',
  cursor: 'pointer',
  selectors: {
    '&:hover': { color: cssVarV2.text.primary },
    '&:disabled': { cursor: 'default', opacity: 0.5 },
  },
});

export const dateMenu = style({
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
});

export const clearDate = style({
  alignSelf: 'flex-end',
  border: 0,
  borderRadius: 6,
  padding: '5px 9px',
  color: cssVarV2.text.secondary,
  background: cssVarV2.layer.background.secondary,
  cursor: 'pointer',
});

export const source = style({
  display: 'block',
  color: cssVarV2.text.tertiary,
  fontSize: 12,
  lineHeight: '18px',
  marginTop: 2,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

export const empty = style({
  padding: '64px 24px',
  textAlign: 'center',
  color: cssVarV2.text.tertiary,
  fontSize: 14,
  border: `1px dashed ${cssVarV2.layer.insideBorder.border}`,
  borderRadius: 10,
});
