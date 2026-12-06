import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import LandingPage from "./pages/LandingPage";
import ContactPage from "./pages/ContactPage";
import Dashboard from "./pages/Dashboard";
import ReviewPage from "./pages/ReviewPage";
import NegotiationArena from "./pages/NegotiationArena";

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/contact" element={<ContactPage />} />
        <Route path="/app" element={<Dashboard />} />
        <Route path="/review/:id" element={<ReviewPage />} />
        <Route path="/negotiate/:id" element={<NegotiationArena />} />

        {/* Catch-all */}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      <p className="disclaimer" role="note">
        Concord is a portfolio project. Its output is not legal advice.
      </p>
    </BrowserRouter>
  );
}
