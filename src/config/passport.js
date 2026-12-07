// import { Strategy as JwtStrategy, ExtractJwt } from "passport-jwt";
const { Strategy: JwtStrategy, ExtractJwt } = require("passport-jwt");

// import { placeholder } from "sequelize/types/lib/operators";
const models = require("../models");
const Users = models.users;

// Role to Designation mapping function
const mapRoleToDesignation = (role) => {
  const roleDesignationMap = {
    'admin': 'Administrator',
    'manager': 'Manager',
    'staff': 'Staff',
    'viewer': 'Viewer',
    'cashier': 'Cashier',
    'inventory_manager': 'Inventory Manager',
    'sales_rep': 'Sales Representative',
    'superAdmin': 'Super Administrator',
    'user': 'User',
    'guest': 'Guest'
  };
  
  return roleDesignationMap[role] || role; // Return mapped designation or original role if not found
};

const opts = {};
opts.jwtFromRequest = ExtractJwt.fromAuthHeaderAsBearerToken();
const jwtSecret = process.env.JWT_SECRET_KEY || process.env.JWT_SECRET;
if (!jwtSecret || String(jwtSecret).length < 16) {
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "JWT_SECRET_KEY is missing or too short (>=16 chars required in production).",
    );
  }
  console.warn(
    "[passport] JWT_SECRET_KEY unset/weak — using insecure dev-only secret. Do not expose this host publicly.",
  );
}
opts.secretOrKey =
  jwtSecret && String(jwtSecret).length >= 16
    ? jwtSecret
    : "insecure-dev-only-secret-change-me";
opts.algorithms = ["HS256"];
// opts.issuer = 'accounts.examplesoft.com';
// opts.audience = 'yoursite.net';

// create jwt strategy
module.exports = (passport) => {
  passport.use(
    new JwtStrategy(opts, (jwt_payload, done) => {
      return Users.findOne({
        where: { id: jwt_payload.id },
        attributes: [
          "id",
          "facilityId",
          "username",
          "firstname",
          "lastname",
          "email",
          "phone",
          "role",
          "departmentId",
          "status",
        ],
      })
        .then((user) => {
          if (!user) return done(null, false);
          const userRole = user.role;
          return done(null, {
            id: user.id,
            facilityId: user.facilityId,
            username: user.username,
            firstname: user.firstname,
            lastname: user.lastname,
            email: user.email,
            phone: user.phone,
            role: userRole,
            designation: mapRoleToDesignation(userRole),
            departmentId: user.departmentId,
            status: user.status,
          });
        })
        .catch((err) => {
          console.error("[passport] JWT user lookup failed:", err.message);
          return done(err, false);
        });
    })
  );
};
