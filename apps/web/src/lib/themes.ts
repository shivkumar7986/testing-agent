export type ThemePresetId =
  | 'azure'
  | 'white'
  | 'black'
  | 'emerald'
  | 'slate'
  | 'indigo'

export interface ThemePalettePreview {
  bg: string
  surface: string
  border: string
  text: string
  textMuted: string
  sidebarBg: string
  sidebarText: string
  sidebarLogoBg: string
  topbarBg: string
  topbarText: string
  primary: string
  primaryText: string
  tableHeaderBg: string
}

export interface ThemeDefinition {
  id: ThemePresetId
  name: string
  badge?: string
  description: string
  highlights: string[]
  light: ThemePalettePreview
  dark: ThemePalettePreview
}

export const DEFAULT_THEME_PRESET: ThemePresetId = 'azure'

export const THEME_DEFINITIONS: ThemeDefinition[] = [
  {
    id: 'azure',
    name: 'Enterprise Azure',
    badge: 'Current',
    description: 'Confident cobalt sidebar & header paired with bright crisp surfaces for high-clarity QA workflows.',
    highlights: ['Cobalt Sidebar & Header', 'Blue Action Buttons', 'Cool Mist Canvas'],
    light: {
      bg: '#F4F6FA',
      surface: '#FFFFFF',
      border: '#D5DFEE',
      text: '#091E42',
      textMuted: '#42526E',
      sidebarBg: '#0747A6',
      sidebarText: '#FFFFFF',
      sidebarLogoBg: '#DEEBFF',
      topbarBg: '#0747A6',
      topbarText: '#FFFFFF',
      primary: '#0052CC',
      primaryText: '#FFFFFF',
      tableHeaderBg: '#E9F2FF',
    },
    dark: {
      bg: '#010B13',
      surface: '#111111',
      border: '#262626',
      text: '#F4F6FA',
      textMuted: '#9CA3AF',
      sidebarBg: '#000000',
      sidebarText: '#F4F6FA',
      sidebarLogoBg: '#4C9AFF',
      topbarBg: '#000000',
      topbarText: '#F4F6FA',
      primary: '#4C9AFF',
      primaryText: '#010B13',
      tableHeaderBg: '#1B1B1B',
    },
  },
  {
    id: 'white',
    name: 'Pure White',
    description: 'Airy, border-crisp monochrome white workspace with clean white navigation chrome and charcoal buttons.',
    highlights: ['White Sidebar', 'White Header', 'Minimal Hairline UI'],
    light: {
      bg: '#F8FAFC',
      surface: '#FFFFFF',
      border: '#E4E4E7',
      text: '#09090B',
      textMuted: '#52525B',
      sidebarBg: '#FFFFFF',
      sidebarText: '#09090B',
      sidebarLogoBg: '#18181B',
      topbarBg: '#FFFFFF',
      topbarText: '#09090B',
      primary: '#18181B',
      primaryText: '#FFFFFF',
      tableHeaderBg: '#F4F4F5',
    },
    dark: {
      bg: '#010B13',
      surface: '#111111',
      border: '#262626',
      text: '#FAFAFA',
      textMuted: '#A1A1AA',
      sidebarBg: '#000000',
      sidebarText: '#FAFAFA',
      sidebarLogoBg: '#FAFAFA',
      topbarBg: '#000000',
      topbarText: '#FAFAFA',
      primary: '#FAFAFA',
      primaryText: '#000000',
      tableHeaderBg: '#1B1B1B',
    },
  },
  {
    id: 'black',
    name: 'Obsidian Black',
    description: 'High-contrast pitch black sidebar, header, and primary buttons over an ultra-clean neutral dashboard canvas.',
    highlights: ['Black Sidebar', 'Black Header', 'Black Buttons'],
    light: {
      bg: '#F4F4F5',
      surface: '#FFFFFF',
      border: '#E4E4E7',
      text: '#09090B',
      textMuted: '#52525B',
      sidebarBg: '#000000',
      sidebarText: '#FAFAFA',
      sidebarLogoBg: '#FFFFFF',
      topbarBg: '#09090B',
      topbarText: '#FAFAFA',
      primary: '#09090B',
      primaryText: '#FFFFFF',
      tableHeaderBg: '#EBECEF',
    },
    dark: {
      bg: '#010B13',
      surface: '#111111',
      border: '#262626',
      text: '#FAFAFA',
      textMuted: '#A1A1AA',
      sidebarBg: '#000000',
      sidebarText: '#FAFAFA',
      sidebarLogoBg: '#FFFFFF',
      topbarBg: '#000000',
      topbarText: '#FAFAFA',
      primary: '#FFFFFF',
      primaryText: '#000000',
      tableHeaderBg: '#1B1B1B',
    },
  },
  {
    id: 'emerald',
    name: 'Emerald Forest',
    description: 'Deep pine navigation paired with crisp emerald controls tailored for QA pass/verification dashboards.',
    highlights: ['Deep Pine Chrome', 'Emerald Buttons', 'Soft Mint Canvas'],
    light: {
      bg: '#F3FAF7',
      surface: '#FFFFFF',
      border: '#CBE7DB',
      text: '#06281E',
      textMuted: '#335C4E',
      sidebarBg: '#064E3B',
      sidebarText: '#FFFFFF',
      sidebarLogoBg: '#D1FAE5',
      topbarBg: '#064E3B',
      topbarText: '#FFFFFF',
      primary: '#059669',
      primaryText: '#FFFFFF',
      tableHeaderBg: '#E6F6EF',
    },
    dark: {
      bg: '#010B13',
      surface: '#111111',
      border: '#262626',
      text: '#ECFDF5',
      textMuted: '#9CA3AF',
      sidebarBg: '#000000',
      sidebarText: '#ECFDF5',
      sidebarLogoBg: '#34D399',
      topbarBg: '#000000',
      topbarText: '#ECFDF5',
      primary: '#34D399',
      primaryText: '#010B13',
      tableHeaderBg: '#1B1B1B',
    },
  },
  {
    id: 'slate',
    name: 'Nordic Slate',
    description: 'Balanced graphite-slate navigation and neutral steel controls designed for glare-free long testing sessions.',
    highlights: ['Graphite Chrome', 'Steel Buttons', 'Cool Neutral Canvas'],
    light: {
      bg: '#F1F5F9',
      surface: '#FFFFFF',
      border: '#CBD5E1',
      text: '#0F172A',
      textMuted: '#475569',
      sidebarBg: '#1E293B',
      sidebarText: '#FFFFFF',
      sidebarLogoBg: '#E2E8F0',
      topbarBg: '#1E293B',
      topbarText: '#FFFFFF',
      primary: '#334155',
      primaryText: '#FFFFFF',
      tableHeaderBg: '#E2E8F0',
    },
    dark: {
      bg: '#010B13',
      surface: '#111111',
      border: '#262626',
      text: '#F1F5F9',
      textMuted: '#94A3B8',
      sidebarBg: '#000000',
      sidebarText: '#F1F5F9',
      sidebarLogoBg: '#CBD5E1',
      topbarBg: '#000000',
      topbarText: '#F1F5F9',
      primary: '#CBD5E1',
      primaryText: '#010B13',
      tableHeaderBg: '#1B1B1B',
    },
  },
  {
    id: 'indigo',
    name: 'Indigo Studio',
    description: 'Midnight indigo chrome and vibrant royal indigo accents inspired by modern developer observability tools.',
    highlights: ['Midnight Indigo', 'Royal Accent Buttons', 'Soft Mist Canvas'],
    light: {
      bg: '#F5F6FC',
      surface: '#FFFFFF',
      border: '#D8DCF0',
      text: '#1E1B4B',
      textMuted: '#4C4B7A',
      sidebarBg: '#1E1B4B',
      sidebarText: '#FFFFFF',
      sidebarLogoBg: '#E0E7FF',
      topbarBg: '#1E1B4B',
      topbarText: '#FFFFFF',
      primary: '#4F46E5',
      primaryText: '#FFFFFF',
      tableHeaderBg: '#E8EBFA',
    },
    dark: {
      bg: '#010B13',
      surface: '#111111',
      border: '#262626',
      text: '#EEF0FF',
      textMuted: '#9CA3AF',
      sidebarBg: '#000000',
      sidebarText: '#EEF0FF',
      sidebarLogoBg: '#818CF8',
      topbarBg: '#000000',
      topbarText: '#EEF0FF',
      primary: '#818CF8',
      primaryText: '#010B13',
      tableHeaderBg: '#1B1B1B',
    },
  },
]

export function getThemeDefinition(id: string | undefined | null): ThemeDefinition {
  return THEME_DEFINITIONS.find((t) => t.id === id) ?? THEME_DEFINITIONS[0]
}
