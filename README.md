# 🌬️ $WINDFALL

> May the $WINDFALL be on you. Every 5 minutes, one random holder wins the pot.

---

## Setup — 4 steps only

### 1. Install dependencies
```bash
npm install
```

### 2. Fill in `.env`
Open the `.env` file. Everything is already filled in **except two things**:

| Field | How to get it |
|---|---|
| `CREATOR_PRIVATE_KEY` | Export from your wallet app → "Export Private Key" |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Firebase Console → Project Settings → Service Accounts → Generate new private key → download JSON → run: `node -e "console.log(JSON.stringify(require('./serviceAccount.json')))"` → paste the output |

### 3. Drop your logo
Put `logo.png` inside the `public/` folder.

### 4. Update your X links
Open `src/App.jsx` and update lines 9–10:
```js
const X_URL         = "https://x.com/YOUR_HANDLE";
const COMMUNITY_URL = "https://x.com/i/communities/YOUR_ID";
```

---

## Running it

**Frontend site:**
```bash
npm run dev
```

**Backend distributor (in a separate terminal):**
```bash
node distributor.js
```

**Build for production:**
```bash
npm run build
```
Deploy the `dist/` folder to Vercel or Netlify.

---

## Deploying the distributor 24/7 (Railway)

1. Push this project to GitHub
2. Go to [railway.app](https://railway.app) → New Project → from GitHub
3. Add all your `.env` variables in the Variables tab
4. Set start command: `node distributor.js`
5. Done — it runs forever

---

## Firestore Rules

Set these in Firebase Console → Firestore → Rules so the site can read publicly:

```js
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /windfall_distributions/{doc} {
      allow read: if true;
      allow write: if false;
    }
    match /windfall_stats/{doc} {
      allow read: if true;
      allow write: if false;
    }
  }
}
```

---

May the $WINDFALL be on you. 🌬️
