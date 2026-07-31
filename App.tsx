import { Toaster } from "@/components/ui/sonner";
import {
  Outlet,
  RouterProvider,
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
} from "@tanstack/react-router";
import { getIdToken, onAuthStateChanged } from "firebase/auth";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  where,
} from "firebase/firestore";
import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Footer } from "./components/Footer";
import { Header } from "./components/Header";
import { AuthContext, type UserType } from "./context/AuthContext";
import { AdminPage } from "./pages/AdminPage";
import { AgentPage } from "./pages/AgentPage";
import { HomePage } from "./pages/HomePage";
import { LoginPage } from "./pages/LoginPage";
import { OwnerPage } from "./pages/OwnerPage";
import { PhotoSlideshowPage } from "./pages/PhotoSlideshowPage";
import { ProfilePage } from "./pages/ProfilePage";
import { auth, db } from "./utils/firebase";
import {
  checkMode,
  clearDataCache,
  clearPhoneSession,
  clearTestSession,
  ensureAdminDoc,
  getCachedUserRole,
  getPhoneSession,
  getTestSession,
  signOutUser,
} from "./utils/firebaseStore";
import type { AppUser } from "./utils/firebaseStore";

const ADMIN_EMAIL = "Guru";
const NEW_LOGO = "/assets/image-019d4503-4266-7396-af3a-623deafe0238.png";

// ─── Admin session persistence ───────────────────────────────────────────────
// Key renamed from "ll_admin_session" → "ll_admin_v2" to invalidate old sessions.
const LS_ADMIN_SESSION = "ll_admin_v2";

function getAdminSession(): boolean {
  try {
    const raw = localStorage.getItem(LS_ADMIN_SESSION);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    // Admin sessions last 7 days
    return (
      parsed.role === "admin" &&
      Date.now() - parsed.ts < 7 * 24 * 60 * 60 * 1000
    );
  } catch {
    return false;
  }
}

function clearAdminSession() {
  localStorage.removeItem(LS_ADMIN_SESSION);
}

let _userType: UserType | null = null;

function buildRouter(userType: UserType | null) {
  const rootRoute = createRootRoute({
    component: () => (
      <div className="min-h-screen flex flex-col bg-background">
        <Header />
        <div className="flex-1">
          <Outlet />
        </div>
        <Footer />
        <Toaster richColors position="top-right" />
      </div>
    ),
  });

  const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: HomePage,
  });

  const agentRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/agent",
    beforeLoad: () => {
      if (!userType) throw redirect({ to: "/" });
      if (userType === "owner") throw redirect({ to: "/owner" });
      if (userType === "admin") throw redirect({ to: "/admin-portal" });
    },
    component: AgentPage,
  });

  const ownerRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/owner",
    beforeLoad: () => {
      if (!userType) throw redirect({ to: "/" });
      if (userType === "agent") throw redirect({ to: "/agent" });
      if (userType === "admin") throw redirect({ to: "/admin-portal" });
    },
    component: OwnerPage,
  });

  // Primary admin route — AdminPage handles dual login/dashboard logic
  const adminPortalRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin-portal",
    // AdminPage renders its own login form when not authenticated.
    // No beforeLoad guard here — let AdminPage handle session check.
    component: AdminPage,
  });

  // Backward-compat redirect: /admin-dashboard → /admin-portal
  const adminDashboardLegacyRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin-dashboard",
    beforeLoad: () => {
      throw redirect({ to: "/admin-portal" });
    },
    component: () => null,
  });

  const adminRedirectRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin",
    beforeLoad: () => {
      throw redirect({ to: "/admin-portal" });
    },
    component: () => null,
  });

  const profileRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/profile",
    component: ProfilePage,
  });

  const photosRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/photos/$id",
    component: () => {
      const { id } = photosRoute.useParams();
      return <PhotoSlideshowPage photoId={id} />;
    },
  });

  const routeTree = rootRoute.addChildren([
    homeRoute,
    agentRoute,
    ownerRoute,
    adminPortalRoute,
    adminDashboardLegacyRoute,
    adminRedirectRoute,
    profileRoute,
    photosRoute,
  ]);

  return createRouter({
    routeTree,
    defaultPreloadStaleTime: 0,
    basepath: "/",
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof buildRouter>;
  }
}

/**
 * Attempt to fetch the user profile from Firestore.
 * Tries by UID first (fast), then falls back to a query by loginId/email.
 * Returns null if Firestore is unreachable — caller handles gracefully.
 */
async function fetchUserProfile(
  uid: string,
  email: string,
): Promise<AppUser | null> {
  // 1. Try by UID (fastest path)
  try {
    const snap = await getDoc(doc(db, "users", uid));
    if (snap.exists()) {
      return { id: uid, ...snap.data() } as AppUser;
    }
  } catch {
    // Firestore unreachable — fall through
  }

  // 2. Try by email/loginId field (handles legacy accounts)
  try {
    const q = query(collection(db, "users"), where("loginId", "==", email));
    const snap = await getDocs(q);
    if (!snap.empty) {
      const data = snap.docs[0].data() as Omit<AppUser, "id">;
      return { id: uid, ...data };
    }
  } catch {
    // Firestore unreachable
  }

  return null;
}

export default function App() {
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [userType, setUserType] = useState<UserType | null>(null);
  const [userName, setUserName] = useState<string | undefined>(undefined);
  const [userLoginId, setUserLoginId] = useState<string | undefined>(undefined);
  const [userCreatedAt, setUserCreatedAt] = useState<string | undefined>(
    undefined,
  );
  // true while we are checking for a persisted session on first load
  const [authChecking, setAuthChecking] = useState(true);
  // Splash screen: only show once per browser session (not on every reload)
  // Key renamed from "ll_splash_shown" → "ll_splash_v2" to ensure fresh display.
  const [showSplash, setShowSplash] = useState(() => {
    if (sessionStorage.getItem("ll_splash_v2")) return false;
    sessionStorage.setItem("ll_splash_v2", "1");
    return true;
  });
  const [splashFading, setSplashFading] = useState(false);
  const routerRef = useRef<ReturnType<typeof buildRouter> | null>(null);

  // Clear stale data cache keys (ll_listings, ll_users, ll_photos_*) once per version.
  // Session keys (ll_admin_v2, ll_phone_v2, ll_role_v2, ll_lang) are NOT touched.
  useEffect(() => {
    clearDataCache();
  }, []);

  // Initialize mode check ONCE during app startup — before any auth or routing
  useEffect(() => {
    checkMode().catch(() => {});
  }, []);

  // Splash screen timer — only runs when splash is actually shown
  useEffect(() => {
    if (!showSplash) return;
    const fadeTimer = setTimeout(() => setSplashFading(true), 4500);
    const hideTimer = setTimeout(() => setShowSplash(false), 5000);
    return () => {
      clearTimeout(fadeTimer);
      clearTimeout(hideTimer);
    };
  }, [showSplash]);

  // Restore persisted session on mount (runs once)
  useEffect(() => {
    let resolved = false;

    // ── Check for test session first (Testing Mode bypass) ─────────────────
    const testSession = getTestSession();
    if (testSession) {
      _userType = testSession.role;
      routerRef.current = buildRouter(testSession.role);
      setUserType(testSession.role);
      setUserName(testSession.name || testSession.loginId);
      setUserLoginId(testSession.loginId);
      setIsLoggedIn(true);
      setAuthChecking(false);
      return;
    }

    // ── Check for persisted admin session ────────────────────────────────────
    if (getAdminSession()) {
      _userType = "admin";
      routerRef.current = buildRouter("admin");
      setUserType("admin");
      setUserName("Admin");
      setUserLoginId(ADMIN_EMAIL); // "Guru"
      setIsLoggedIn(true);
      setAuthChecking(false);
      // Re-write admin doc on every refresh so role:admin is always in Firestore
      ensureAdminDoc();
      // If Firebase Auth already has a session (from a previous sign-in), force-refresh
      // the ID token so Firestore rules that require request.auth != null are satisfied.
      if (auth.currentUser) {
        getIdToken(auth.currentUser, true).catch(() => {
          // Token refresh failed silently — Firestore reads will fall back to
          // localStorage-only mode. No action needed.
        });
      }
      return;
    }

    const unsub = onAuthStateChanged(auth, async (firebaseUser) => {
      if (resolved) return; // only run once on initial load
      resolved = true;

      if (firebaseUser) {
        // Firebase Auth session is valid — try to fetch profile from Firestore
        const email = firebaseUser.email ?? "";
        const createdAt = firebaseUser.metadata?.creationTime || undefined;

        const profile = await fetchUserProfile(firebaseUser.uid, email);

        if (profile) {
          // Full profile found — restore everything
          _userType = profile.role as UserType;
          routerRef.current = buildRouter(profile.role as UserType);
          setUserType(profile.role as UserType);
          setUserName(profile.name);
          setUserLoginId(
            profile.loginId || profile.email || profile.mobile || email,
          );
          setUserCreatedAt(createdAt);
          setIsLoggedIn(true);
          setAuthChecking(false);
          return;
        }

        // Firestore profile missing — use cached role (set during login) so agents
        // are not wrongly defaulted to owner role.
        const fallbackRole = getCachedUserRole() ?? "owner";
        _userType = fallbackRole;
        routerRef.current = buildRouter(fallbackRole);
        setUserType(fallbackRole);
        setUserName(email);
        setUserLoginId(email);
        setUserCreatedAt(createdAt);
        setIsLoggedIn(true);
        setAuthChecking(false);
        return;
      }

      // No Firebase Auth session — check phone session cache
      const phoneSession = getPhoneSession();
      if (phoneSession) {
        _userType = phoneSession.role;
        routerRef.current = buildRouter(phoneSession.role);
        setUserType(phoneSession.role);
        setUserName(phoneSession.name || phoneSession.loginId);
        setUserLoginId(phoneSession.loginId);
        setIsLoggedIn(true);
      }

      setAuthChecking(false);
    });

    return () => unsub();
  }, []);

  const logout = async () => {
    // Capture current user type BEFORE clearing state so redirect is correct
    const currentType = _userType;
    clearAdminSession();
    clearTestSession();
    await signOutUser();
    clearPhoneSession();
    setIsLoggedIn(false);
    setUserType(null);
    setUserName(undefined);
    setUserLoginId(undefined);
    setUserCreatedAt(undefined);
    _userType = null;
    routerRef.current = null;
    // Redirect based on who logged out:
    // - Admin → /admin-portal (their login page)
    // - Owner / Agent → / (home / user login page)
    const redirectTo = currentType === "admin" ? "/admin-portal" : "/";
    window.history.replaceState(null, "", redirectTo);
  };

  const handleLogin = (
    type: UserType,
    name?: string,
    loginId?: string,
    createdAt?: string,
  ) => {
    _userType = type;
    const newRouter = buildRouter(type);
    routerRef.current = newRouter;
    setUserType(type);
    setUserName(name);
    setUserLoginId(loginId);
    setUserCreatedAt(createdAt);
    setIsLoggedIn(true);
    // Navigate after a microtask so React state flushes first — no full reload
    // Admin → /admin-portal. Owner and Agent → / (Home Page).
    // The Home Page shows a "Go to My Dashboard" button for the correct role.
    let destination: string;
    if (type === "admin") {
      destination = "/admin-portal";
    } else {
      destination = "/";
    }
    setTimeout(() => {
      newRouter.navigate({ to: destination });
    }, 0);
  };

  // Show splash screen only on the very first load of the browser session
  if (showSplash) {
    return (
      <div
        className="fixed inset-0 flex flex-col items-center justify-center bg-[#1a3a5c] z-50 transition-opacity duration-500"
        style={{ opacity: splashFading ? 0 : 1 }}
      >
        <img
          src={NEW_LOGO}
          alt="Land Linkers"
          className="w-[120px] h-[120px] rounded-2xl shadow-xl mb-5"
        />
        <div className="text-white text-4xl font-bold mb-2">Land Linkers</div>
        <div className="text-white/70 text-sm tracking-widest uppercase">
          Connecting Spaces
        </div>
      </div>
    );
  }

  // Auth still resolving after splash hides — minimal spinner
  if (authChecking) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#1a3a5c]">
        <Loader2 className="w-8 h-8 animate-spin text-white/60" />
      </div>
    );
  }

  if (!isLoggedIn || !routerRef.current) {
    const path = window.location.pathname;
    const isAdminPortalPath =
      path === "/admin-portal" ||
      path.startsWith("/admin-portal/") ||
      path === "/admin-dashboard" ||
      path.startsWith("/admin-dashboard/");

    if (isAdminPortalPath) {
      // Build a minimal router just for the admin portal — AdminPage handles its own login form
      const adminOnlyRouter = buildRouter("admin");
      return (
        <AuthContext.Provider
          value={{
            userType: "admin",
            userName: "Admin",
            userLoginId: ADMIN_EMAIL,
            userCreatedAt: undefined,
            onLogout: logout,
          }}
        >
          <RouterProvider router={adminOnlyRouter} />
        </AuthContext.Provider>
      );
    }

    return (
      <>
        <Toaster richColors position="top-right" />
        <LoginPage onLogin={handleLogin} />
      </>
    );
  }

  return (
    <AuthContext.Provider
      value={{
        userType,
        userName,
        userLoginId,
        userCreatedAt,
        onLogout: logout,
      }}
    >
      <RouterProvider router={routerRef.current} />
    </AuthContext.Provider>
  );
}
