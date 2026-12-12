import { permissionFor } from '../../../lib/roles.mjs';

export function requireApp(role,app,{write=false}={}) {
  const permission=permissionFor(role);
  if (!permission?.apps.includes(app)) throw Error('Your workstation role cannot open '+app);
  if (write && (permission.readOnly || permission.readOnlyApps.includes(app))) {
    throw Error('Your workstation role has read-only access to '+app);
  }
}
