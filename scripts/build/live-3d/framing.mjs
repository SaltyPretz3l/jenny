// Owns the camera maths: where to stand to see a model, when a new version needs framing again, and the
// keyboard's turn and zoom steps. No GPU, so Node tests import it.

import { Box3, Frustum, Matrix4, Sphere, Spherical, Vector3 } from 'three';

// The default view: a little from the right and above.
const VIEW_DIRECTION = new Vector3(0.55, 0.4, 1).normalize();
const RADIUS_CHANGE = 4;

// The bounding sphere of what is drawn, in world space; null when it has no finite extent.
export function boundingSphereOf(root) {
  root.updateMatrixWorld(true);
  const sphere = new Box3().setFromObject(root).getBoundingSphere(new Sphere());
  const finite = [sphere.center.x, sphere.center.y, sphere.center.z, sphere.radius].every(Number.isFinite);
  if (!finite || sphere.radius < 0) return null;
  sphere.radius = Math.max(sphere.radius, 1e-6);
  return sphere;
}

export function framingFor(sphere, fovDegrees, aspect) {
  const halfVertical = (fovDegrees * Math.PI) / 360;
  const halfHorizontal = Math.atan(Math.tan(halfVertical) * aspect);
  const distance = (sphere.radius / Math.sin(Math.min(halfVertical, halfHorizontal))) * 1.05;
  return {
    position: sphere.center.clone().addScaledVector(VIEW_DIRECTION, distance),
    target: sphere.center.clone(),
  };
}

// Clip planes that hold the whole sphere from where the camera stands now, however far it was zoomed.
export function fitClipPlanes(camera, sphere) {
  const distance = camera.position.distanceTo(sphere.center);
  camera.near = Math.max(distance - sphere.radius * 1.5, sphere.radius / 500);
  camera.far = distance + sphere.radius * 1.5;
  camera.updateProjectionMatrix();
}

export function isOutOfView(camera, sphere) {
  fitClipPlanes(camera, sphere);
  camera.updateMatrixWorld(true);
  const projection = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  return !new Frustum().setFromProjectionMatrix(projection).intersectsSphere(sphere);
}

export function needsReframe(camera, previous, next) {
  const ratio = next.radius / previous.radius;
  return ratio > RADIUS_CHANGE || ratio < 1 / RADIUS_CHANGE || isOutOfView(camera, next);
}

// The camera position after turning about the target and scaling its distance from it.
export function orbitStep(position, target, { azimuth = 0, polar = 0, scale = 1 }) {
  const spherical = new Spherical().setFromVector3(position.clone().sub(target));
  spherical.theta += azimuth;
  spherical.phi += polar;
  spherical.radius *= scale;
  spherical.makeSafe();
  return new Vector3().setFromSpherical(spherical).add(target);
}
