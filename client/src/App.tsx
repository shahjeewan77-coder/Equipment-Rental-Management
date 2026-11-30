import { useEffect, type ReactNode } from "react";
import { Route, Switch, Redirect, useLocation } from "wouter";
import { useAuth } from "./_core/useAuth";
import { useAccount } from "./lib/useAccount";
import { TrackingProvider } from "./lib/trackingProvider";
import Home from "./pages/Home";
import Login from "./pages/Login";
import ForgotPassword from "./pages/ForgotPassword";
import Signup from "./pages/Signup";
import Dashboard from "./pages/Dashboard";
import Orders from "./pages/Orders";
import NewOrder from "./pages/NewOrder";
import OrderDetail from "./pages/OrderDetail";
import Invoices from "./pages/Invoices";
import Rentals from "./pages/Rentals";
import Stock from "./pages/Stock";
import StockMovements from "./pages/StockMovements";
import Customers from "./pages/Customers";
import CustomerLedger from "./pages/CustomerLedger";
import Ledger from "./pages/Ledger";
import Vehicles from "./pages/Vehicles";
import Users from "./pages/Users";
import Download from "./pages/Download";
import Sync from "./pages/Sync";
import Tracking from "./pages/Tracking";
import AuditLog from "./pages/AuditLog";
import SmsSettings from "./pages/SmsSettings";
import ApiIntegrations from "./pages/ApiIntegrations";

type Level = "auth" | "owner" | "driver";

function RedirectAway() {
  const [, navigate] = useLocation();
  useEffect(() => {
    navigate("/", { replace: true });
  }, [navigate]);
  return <div className="p-8 text-muted-foreground">Redirecting…</div>;
}

function Protected({ children, level = "auth" }: { children: ReactNode; level?: Level }) {
  const { user, isLoading } = useAuth();
  const { account, isLoading: accountLoading } = useAccount();

  if (isLoading || (user && accountLoading)) return <div className="p-8 text-muted-foreground">Loading…</div>;
  if (!user) return <Redirect to="/login" />;
  if (!account) return <RedirectAway />;

  if (level === "owner" && account.role !== "owner") return <RedirectAway />;
  if (level === "driver" && account.role !== "driver") return <RedirectAway />;

  return <>{children}</>;
}

export default function App() {
  return (
    <TrackingProvider>
      <Switch>
        <Route path="/login" component={Login} />
        <Route path="/forgot-password" component={ForgotPassword} />
        <Route path="/signup" component={Signup} />
        <Route path="/download" component={Download} />

        <Route path="/">
          <Protected>
            <Home />
          </Protected>
        </Route>
        <Route path="/dashboard">
          <Protected>
            <Dashboard />
          </Protected>
        </Route>
        <Route path="/orders/new">
          <Protected>
            <NewOrder />
          </Protected>
        </Route>
        <Route path="/orders/:id">
          <Protected>
            <OrderDetail />
          </Protected>
        </Route>
        <Route path="/orders">
          <Protected>
            <Orders />
          </Protected>
        </Route>
        <Route path="/invoices">
          <Protected level="owner">
            <Invoices />
          </Protected>
        </Route>
        <Route path="/rentals">
          <Protected>
            <Rentals />
          </Protected>
        </Route>
        <Route path="/stock">
          <Protected>
            <Stock />
          </Protected>
        </Route>
        <Route path="/stock/:equipmentId/movements">
          <Protected level="owner">
            <StockMovements />
          </Protected>
        </Route>
        <Route path="/customers">
          <Protected>
            <Customers />
          </Protected>
        </Route>
        <Route path="/customers/:id/ledger">
          <Protected level="owner">
            <CustomerLedger />
          </Protected>
        </Route>
        <Route path="/ledger">
          <Protected level="owner">
            <Ledger />
          </Protected>
        </Route>
        <Route path="/vehicles">
          <Protected level="owner">
            <Vehicles />
          </Protected>
        </Route>
        <Route path="/users">
          <Protected level="owner">
            <Users />
          </Protected>
        </Route>
        <Route path="/tracking">
          <Protected level="owner">
            <Tracking />
          </Protected>
        </Route>
        <Route path="/audit">
          <Protected level="owner">
            <AuditLog />
          </Protected>
        </Route>
        <Route path="/sms">
          <Protected level="owner">
            <SmsSettings />
          </Protected>
        </Route>
        <Route path="/integrations">
          <Protected level="owner">
            <ApiIntegrations />
          </Protected>
        </Route>
        <Route path="/sync">
          <Protected>
            <Sync />
          </Protected>
        </Route>

        <Route>{() => <div className="p-8">Not found</div>}</Route>
      </Switch>
    </TrackingProvider>
  );
}
