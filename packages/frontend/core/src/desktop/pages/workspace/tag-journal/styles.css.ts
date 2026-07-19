import { cssVarV2 } from '@toeverything/theme/v2';
import { createContainer, style } from '@vanilla-extract/css';

const tagJournalPageContainer = createContainer('tag-journal-page');

export const viewHeader = style({
  width: '100%',
  height: '100%',
  padding: '0 24px',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
});

export const tagJournalPage = style({
  boxSizing: 'border-box',
  width: '100%',
  height: '100%',
  minHeight: 0,
  maxWidth: 1240,
  margin: '0 auto',
  padding: '36px 24px 120px',
  overflow: 'auto',
  overscrollBehavior: 'contain',
  containerName: tagJournalPageContainer,
  containerType: 'inline-size',
});

export const pageTitle = style({
  margin: 0,
  fontSize: 40,
  lineHeight: '50px',
  color: cssVarV2.text.primary,
});

export const pageSubtitle = style({
  marginTop: 8,
  marginBottom: 32,
  color: cssVarV2.text.secondary,
  fontSize: 14,
});

export const dailyPanel = style({
  width: '100%',
  maxWidth: 944,
  margin: '0 auto',
  padding: '12px 50px 120px',
});

export const dateSection = style({
  marginBottom: 28,
  scrollMarginTop: 20,
});

export const dateHeadingRow = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 16,
  minHeight: 32,
  '@container': {
    [`${tagJournalPageContainer} (max-width: 560px)`]: {
      alignItems: 'flex-start',
      flexDirection: 'column',
      gap: 6,
    },
  },
});

export const dateHeading = style({
  color: cssVarV2.text.secondary,
  fontSize: 14,
  fontWeight: 600,
});

export const dailyJournalLink = style({
  borderRadius: 6,
  color: cssVarV2.text.secondary,
  fontSize: 13,
  fontWeight: 500,
  lineHeight: '20px',
  padding: '4px 8px',
  textDecoration: 'none',
  whiteSpace: 'nowrap',
  selectors: {
    '&:hover': {
      background: cssVarV2.layer.background.hoverOverlay,
      color: cssVarV2.text.primary,
    },
    '&:focus-visible': {
      outline: `2px solid ${cssVarV2.button.primary}`,
      outlineOffset: 2,
    },
  },
});

export const sectionShell = style({
  width: '100%',
});

export const generatedDivider = style({
  borderTop: `1px solid ${cssVarV2.layer.insideBorder.border}`,
  margin: '16px 0 12px',
});

export const sectionHeadingRow = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 16,
});

export const sectionHeading = style({
  appearance: 'none',
  border: 0,
  background: 'transparent',
  color: cssVarV2.text.primary,
  display: 'flex',
  alignItems: 'center',
  gap: 7,
  padding: 0,
  fontSize: 24,
  lineHeight: '32px',
  fontWeight: 600,
  cursor: 'pointer',
});

export const disclosure = style({
  width: 16,
  color: cssVarV2.icon.secondary,
  fontSize: 14,
});

export const tagDot = style({
  width: 9,
  height: 9,
  borderRadius: '50%',
  background: 'currentColor',
});

export const sectionJournalLink = style({
  color: cssVarV2.text.secondary,
  fontSize: 13,
  lineHeight: '20px',
  textDecoration: 'none',
  whiteSpace: 'nowrap',
  selectors: {
    '&:hover': {
      color: cssVarV2.text.primary,
    },
  },
});

export const sectionBody = style({
  padding: '10px 0 0 23px',
  '@container': {
    [`${tagJournalPageContainer} (max-width: 560px)`]: {
      paddingLeft: 0,
    },
  },
});

export const sectionEditor = style({
  display: 'flex',
  flexDirection: 'column',
  minHeight: 120,
  borderRadius: 8,
  border: `1px solid ${cssVarV2.layer.insideBorder.border}`,
  padding: '8px 0',
});

export const sectionLoading = style({
  padding: 16,
  color: cssVarV2.text.secondary,
});

export const sectionError = style({
  padding: 12,
  color: cssVarV2.status.error,
  fontSize: 13,
});

export const pageHeading = style({
  minWidth: 0,
});

export const journalMain = style({
  minWidth: 0,
  width: '100%',
  maxWidth: 944,
  margin: '0 auto',
});

export const sidebarTagJournal = style({
  margin: '0 16px 12px',
  padding: '10px 12px',
  borderTop: `1px solid ${cssVarV2.layer.insideBorder.border}`,
  borderBottom: `1px solid ${cssVarV2.layer.insideBorder.border}`,
  color: cssVarV2.text.primary,
});

export const sidebarTagJournalSummary = style({
  display: 'flex',
  alignItems: 'flex-start',
  gap: 8,
  minWidth: 0,
});

export const sidebarTagDot = style({
  width: 7,
  height: 7,
  marginTop: 5,
  flexShrink: 0,
  borderRadius: '50%',
  background: cssVarV2.button.primary,
});

export const sidebarTagJournalText = style({
  display: 'grid',
  minWidth: 0,
  flex: 1,
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  columnGap: 8,
  rowGap: 2,
  alignItems: 'baseline',
});

export const sidebarTagJournalName = style({
  overflow: 'hidden',
  color: cssVarV2.text.primary,
  fontSize: 13,
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

export const sidebarTagJournalDate = style({
  color: cssVarV2.text.secondary,
  fontSize: 11,
  whiteSpace: 'nowrap',
});

export const sidebarTagJournalStatus = style({
  gridColumn: '1 / -1',
  color: cssVarV2.text.secondary,
  fontSize: 11,
  lineHeight: '16px',
});

export const sidebarTagJournalActions = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: 6,
  marginTop: 8,
});

export const sidebarTagJournalOpen = style({
  display: 'inline-flex',
  minHeight: 28,
  alignItems: 'center',
  borderRadius: 6,
  padding: '0 9px',
  background: cssVarV2.button.primary,
  color: 'white',
  fontSize: 12,
  fontWeight: 500,
  textDecoration: 'none',
  selectors: {
    '&:focus-visible': {
      outline: `2px solid ${cssVarV2.button.primary}`,
      outlineOffset: 2,
    },
  },
});

export const sidebarTagJournalError = style({
  marginTop: 6,
  color: cssVarV2.status.error,
  fontSize: 11,
  lineHeight: '16px',
});
