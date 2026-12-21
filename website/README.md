# Neo MCP Website

This is the official website for the Neo MCP Server, built with modern HTML, CSS, and JavaScript. The site is designed to be deployed on Netlify.

## 📁 Structure

```
website/
├── index.html              # Main landing page
├── 404.html               # Custom 404 error page
├── docs/
│   └── index.html         # Documentation index
├── assets/
│   ├── css/
│   │   └── modern-theme.css  # Shared site stylesheet
│   ├── js/
│   │   └── site.js           # Navigation, code copying and API filter
│   ├── images/
│   │   └── neo-logo.svg   # Neo N3 logo
│   └── favicon.svg        # Site favicon
├── netlify.toml           # Netlify deployment configuration
├── robots.txt             # SEO robots file
├── sitemap.xml            # Site sitemap
└── README.md              # This file
```

## 🚀 Deployment to Netlify

### Automatic Deployment (Recommended)

1. **Connect your repository to Netlify:**
   - Go to [Netlify](https://netlify.com)
   - Click "New site from Git"
   - Connect your GitHub repository
   - Set the base directory to `website`
   - Set the publish directory to `.` (current directory)

2. **Configuration:**
   - The `netlify.toml` file is already configured
   - No build command needed (static site)
   - Custom headers and redirects are pre-configured

3. **Deploy:**
   - Netlify will automatically deploy when you push to the main branch
   - The site will be available at your Netlify subdomain

### Manual Deployment

1. **Build the site** (if needed):
   ```bash
   # No build step required - it's a static site
   ```

2. **Deploy to Netlify:**
   - Zip the `website` folder contents
   - Upload to Netlify dashboard
   - Or use Netlify CLI:
   ```bash
   npm install -g netlify-cli
   netlify deploy --dir=website --prod
   ```

## 🔧 Local Development

### Simple HTTP Server

```bash
# Python 3
cd website
python -m http.server 3000

# Node.js
cd website
npx serve -p 3000

# PHP
cd website
php -S localhost:3000
```

### Netlify Dev (Recommended)

```bash
# Install Netlify CLI
npm install -g netlify-cli

# Run local development server with Netlify features
cd website
netlify dev
```

This provides:
- Local server with redirects and headers
- Environment variables
- Function testing (if added later)

## Updating the site

The landing page, documentation, examples, release notes and 404 page are static HTML.
Keep the top-level navigation, footer and skip link consistent. Use a single main heading
and a section ID for every local contents link. Add public pages to `sitemap.xml` and
map their extensionless URLs in `netlify.toml`.

- Edit `assets/css/modern-theme.css` for type, spacing, light and dark colors, and narrow layouts.
- Edit `assets/js/site.js` for the menu, table labels, tool filtering and clipboard feedback.
- Use `<pre data-label="…"><code>…</code></pre>` for a copyable example.
- Keep the asset query versions in sync across pages when changing immutable assets.
- Update the API tool directory with the public registry. The documentation tests compare tool names and chains directly.

From the repository root, run `npm run test:unit -- --runInBand tests/documentation-surface.test.ts tests/website-navigation.test.ts`.
Check narrow and wide windows at normal and enlarged text sizes. Test the menu with
the keyboard, the tool filter with no matches, and copying when clipboard access is blocked.

## 🔍 SEO Optimization

The site includes:
- Semantic HTML structure
- Meta tags for social sharing
- Structured data potential
- Sitemap and robots.txt
- Performance optimizations

### Analytics Setup

Add analytics tracking code to the JavaScript files or HTML templates:

```javascript
// Google Analytics 4
gtag('config', 'GA_MEASUREMENT_ID');

// Or other analytics providers
```

## 📊 Performance

The site is optimized for performance:
- Minimal dependencies
- Optimized images (SVG for logos)
- CSS and JS minification (via Netlify)
- Modern browser features
- Lazy loading potential

## 🔒 Security

Security features included:
- Content Security Policy headers
- XSS protection headers
- HTTPS enforcement (via Netlify)
- Input sanitization in JavaScript

## 🐛 Troubleshooting

### Common Issues

1. **404 errors on deployment:**
   - Check `netlify.toml` redirects
   - Ensure file paths are correct

2. **Images not loading:**
   - Check file paths (use absolute paths starting with `/`)
   - Ensure images are in the `assets/images/` directory

3. **JavaScript not working:**
   - Check browser console for errors
   - Ensure all script files are included

4. **CSS not applying:**
   - Check for syntax errors in CSS
   - Ensure CSS file is linked correctly

### Development Tips

- Use browser developer tools for debugging
- Test on multiple devices and browsers
- Use Lighthouse for performance auditing
- Test form submissions and interactive features

## 📞 Support

For website-specific issues:
- Check this README
- Review Netlify documentation
- Check browser console for errors

For Neo MCP Server issues:
- See the main project documentation
- Open issues on the GitHub repository

## 📄 License

This website is part of the Neo MCP Server project and follows the same MIT license. 