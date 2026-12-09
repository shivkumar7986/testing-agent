export type ThemePresetId =
  | 'azure'
  | 'white'
  | 'deep-twilight'
  | 'royal-blue'
  | 'bright-indigo'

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
  palette: ThemePalettePreview
}

export const DEFAULT_THEME_PRESET: ThemePresetId = 'azure'

export const THEME_DEFINITIONS: ThemeDefinition[] = [
  {
    id: 'azure',
    name: 'Enterprise Azure',
    badge: 'Current',
    description: 'Confident cobalt sidebar & header paired with bright crisp surfaces for high-clarity QA workflows.',
    palette: {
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
  },
  {
    id: 'white',
    name: 'Pure White',
    description: 'Airy, border-crisp monochrome white workspace with clean white navigation chrome and charcoal buttons.',
    palette: {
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
  },
  {
    id: 'deep-twilight',
    name: 'Deep Twilight',
    description: 'Deep midnight navy chrome and primary accents (#03045e) for focused enterprise testing.',
    palette: {
      bg: '#F4F5FB',
      surface: '#FFFFFF',
      border: '#D0D5F0',
      text: '#03045e',
      textMuted: '#3D427A',
      sidebarBg: '#03045e',
      sidebarText: '#FFFFFF',
      sidebarLogoBg: '#E0E2FA',
      topbarBg: '#03045e',
      topbarText: '#FFFFFF',
      primary: '#03045e',
      primaryText: '#FFFFFF',
      tableHeaderBg: '#E6E8FA',
    },
  },
  {
    id: 'royal-blue',
    name: 'Royal Blue',
    description: 'Classic royal blue navigation and action accents (#0c63e7) balanced for crisp readability.',
    palette: {
      bg: '#F3F7FE',
      surface: '#FFFFFF',
      border: '#CFE0FA',
      text: '#0A2540',
      textMuted: '#3C5570',
      sidebarBg: '#0c63e7',
      sidebarText: '#FFFFFF',
      sidebarLogoBg: '#E0ECFD',
      topbarBg: '#0c63e7',
      topbarText: '#FFFFFF',
      primary: '#0c63e7',
      primaryText: '#FFFFFF',
      tableHeaderBg: '#E5EFFD',
    },
  },
  {
    id: 'bright-indigo',
    name: 'Bright Indigo',
    description: 'Energetic electric indigo-blue chrome and primary buttons (#0d41e1) for modern QA dashboards.',
    palette: {
      bg: '#F3F5FD',
      surface: '#FFFFFF',
      border: '#CFD8F8',
      text: '#0C1A4B',
      textMuted: '#3B4978',
      sidebarBg: '#0d41e1',
      sidebarText: '#FFFFFF',
      sidebarLogoBg: '#E1E8FD',
      topbarBg: '#0d41e1',
      topbarText: '#FFFFFF',
      primary: '#0d41e1',
      primaryText: '#FFFFFF',
      tableHeaderBg: '#E5EBFC',
    },
  },
]

export function getThemeDefinition(id: string | undefined | null): ThemeDefinition {
  return THEME_DEFINITIONS.find((t) => t.id === id) ?? THEME_DEFINITIONS[0]
}
