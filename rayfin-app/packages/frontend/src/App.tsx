//-----------------------------------------------------------------------
// The Fabric sign-in gate in Root.tsx protects the hosted functions UI.
//-----------------------------------------------------------------------

import { useContext } from 'react';

import HostedChecklist from './HostedChecklist';
import { AuthContext } from './hooks/auth.context';

function App() {
  // The Fabric account that is already signed in; the Microsoft sign-in for the checks reuses it instead of asking for an account again.
  const signInHint = useContext(AuthContext)?.session?.user?.email;
  return <HostedChecklist signInHint={signInHint} />;
}

export default App;
