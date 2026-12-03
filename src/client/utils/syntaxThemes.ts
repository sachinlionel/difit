import { type PrismTheme, themes } from 'prism-react-renderer';

// Helper function to remove background colors from theme
function removeBackgrounds(theme: PrismTheme) {
  return {
    ...theme,
    styles: theme.styles.map((style: PrismTheme['styles'][number]) => ({
      ...style,
      style: {
        ...style.style,
        background: undefined,
        backgroundColor: undefined,
      },
    })),
  };
}

// prism-react-renderer's "github" theme colors strings pink (#e3116c), which is hard to read
// on the green added-line background. GitHub itself renders strings dark navy; use that.
function fixGithubStrings(theme: PrismTheme): PrismTheme {
  return {
    ...theme,
    styles: theme.styles.map((style) =>
      style.types.includes('string')
        ? { ...style, style: { ...style.style, color: '#0a3069' } }
        : style,
    ),
  };
}

export function getSyntaxTheme(syntaxTheme: string) {
  let baseTheme;

  // Map theme IDs to prism-react-renderer built-in themes
  switch (syntaxTheme) {
    case 'github':
      baseTheme = fixGithubStrings(themes.github);
      break;
    case 'vsLight':
      baseTheme = themes.vsLight;
      break;
    case 'oneLight':
      baseTheme = themes.oneLight;
      break;
    case 'gruvboxMaterialLight':
      baseTheme = themes.gruvboxMaterialLight;
      break;
    case 'nightOwlLight':
      baseTheme = themes.nightOwlLight;
      break;
    case 'vsDark':
      baseTheme = themes.vsDark;
      break;
    case 'oneDark':
      baseTheme = themes.oneDark;
      break;
    case 'gruvboxMaterialDark':
      baseTheme = themes.gruvboxMaterialDark;
      break;
    case 'nightOwl':
      baseTheme = themes.nightOwl;
      break;
    case 'dracula':
      baseTheme = themes.dracula;
      break;
    case 'okaidia':
      baseTheme = themes.okaidia;
      break;
    default:
      baseTheme = themes.vsDark; // Default to VS Dark
  }

  return removeBackgrounds(baseTheme);
}
