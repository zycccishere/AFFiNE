import { cssVarV2 } from '@toeverything/theme/v2';
import { style } from '@vanilla-extract/css';

export const card = style({
  flexShrink: 0,
  margin: '0 24px 20px',
  padding: 20,
  minHeight: 132,
  display: 'flex',
  alignItems: 'center',
  gap: 16,
  borderRadius: 12,
  border: `1px solid ${cssVarV2.layer.insideBorder.border}`,
  backgroundColor: cssVarV2.layer.background.secondary,
  boxShadow: '0 2px 8px rgba(0, 0, 0, 0.04)',
  cursor: 'pointer',
  transition: 'border-color 160ms ease, box-shadow 160ms ease',
  selectors: {
    '&:hover': {
      borderColor: cssVarV2.button.primary,
      boxShadow: '0 4px 14px rgba(0, 0, 0, 0.08)',
    },
  },
  '@media': {
    'screen and (max-width: 720px)': {
      alignItems: 'flex-start',
      flexWrap: 'wrap',
    },
  },
});

export const icon = style({
  width: 48,
  height: 48,
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: 12,
  color: cssVarV2.icon.activated,
  backgroundColor: cssVarV2.layer.background.primary,
  fontSize: 26,
  border: `1px solid ${cssVarV2.layer.insideBorder.border}`,
});

export const content = style({
  minWidth: 0,
  flex: 1,
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
});

export const titleRow = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 10,
});

export const title = style({
  margin: 0,
  color: cssVarV2.text.primary,
  fontSize: 20,
  lineHeight: '28px',
  fontWeight: 600,
});

export const status = style({
  padding: '2px 8px',
  borderRadius: 999,
  color: cssVarV2.text.secondary,
  backgroundColor: cssVarV2.layer.background.primary,
  fontSize: 12,
  lineHeight: '18px',
  selectors: {
    '&[data-state="materialized"]': {
      color: cssVarV2.button.success,
    },
    '&[data-state="archived"]': {
      color: cssVarV2.text.secondary,
    },
    '&[data-state="orphaned"]': {
      color: cssVarV2.status.error,
    },
  },
});

export const description = style({
  maxWidth: 680,
  margin: 0,
  color: cssVarV2.text.secondary,
  fontSize: 14,
  lineHeight: '20px',
});

export const date = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 6,
  color: cssVarV2.text.secondary,
  fontSize: 12,
  lineHeight: '18px',
});

export const dateToday = style({
  color: cssVarV2.text.primary,
  fontWeight: 500,
});

export const dateTimezone = style({
  selectors: {
    '&::before': {
      content: '·',
      marginRight: 6,
    },
  },
});

export const openButton = style({
  flexShrink: 0,
  '@media': {
    'screen and (max-width: 720px)': {
      marginLeft: 64,
    },
  },
});
