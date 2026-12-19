# Guide de Publication — MDSK TV (Google Play Store & Autres Stores)

Votre projet **MDSK TV** inclut désormais :
- Une **PWA complète** avec icônes PNG (`192×192`, `512×512`, `maskable`), `manifest.webmanifest`, `sw.js`, `privacy.html` et `terms.html`.
- Un **projet natif Android + Android TV** (`android/`) embarquant son propre proxy streaming Java anti-CORS (`LocalProxyServer.java`) pour fonctionner 100 % en autonome sur téléphone, tablette et Android TV.
- Un **workflow GitHub Actions** (`.github/workflows/build-stores.yml`) qui compile automatiquement le `.apk` et le `.aab` (Android App Bundle) dans le cloud.

---

## 1. Google Play Store (Téléphones, Tablettes & Android TV)
1. Ouvrez l'onglet **Actions** de votre dépôt GitHub : `https://github.com/Danito1038/mdsk-tv/actions`.
2. Téléchargez l'artefact **`MDSK-TV-Android-Release`** qui contient :
   - `app-release.aab` (Android App Bundle requis par Google Play Console)
   - `app-release.apk` (installable directement sur Android / Android TV)
3. Pour la mise en ligne finale sur **Google Play Console** (`play.google.com/console`) :
   - Signez le `.aab` avec votre propre clé Play App Signing (ou via `jarsigner` / Android Studio *Generate Signed Bundle*).
   - Utilisez les visuels générés dans `store-assets/` (`feature-graphic-1024x500.png`, `tv-banner-320x180.png`) et `wwwroot/icons/icon-512.png`.
   - Renseignez l'URL de confidentialité : `https://<votre-domaine>/privacy.html`.
   - Cochez la compatibilité **Android TV** si souhaité (`LEANBACK_LAUNCHER` déjà configuré).

## 2. Amazon Appstore & Samsung Galaxy Store (Android)
- Importez directement `app-release.apk` (ou le `.aab` selon le portail) avec `icon-512.png` et `feature-graphic-1024x500.png`.

## 3. Microsoft Store (Windows 10 / Windows 11)
1. Déployez le dépôt sur **Vercel** (configuration déjà prête dans `vercel.json`) pour obtenir une URL HTTPS publique.
2. Allez sur **[pwabuilder.com](https://www.pwabuilder.com)**, collez votre URL Vercel, puis cliquez sur **Package for Stores → Windows** pour générer le `.msix` prêt à soumettre sur **Microsoft Partner Center**.

## 4. Apple App Store (iPhone / iPad)
- **Option rapide sans Mac** : sur [pwabuilder.com](https://www.pwabuilder.com), générez le package iOS depuis votre URL Vercel (ou utilisez Capacitor avec Xcode pour publier sur App Store Connect).
- **Installation directe sans Store** : les utilisateurs iOS/iPadOS peuvent déjà installer MDSK TV depuis Safari via *Partager → Sur l'écran d'accueil*.
