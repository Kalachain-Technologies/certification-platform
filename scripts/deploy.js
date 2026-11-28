// Deploys CertificateSBT using the artifact produced by scripts/compile.js.
// Runs against Hardhat's in-process network by default (npx hardhat run
// scripts/deploy.js) or against Polygon Amoy if run with --network amoy
// (after filling in .env, see .env.example).
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");

async function main() {
  const artifactPath = path.join(__dirname, "..", "build", "CertificateSBT.json");
  const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf8"));

  const [deployer] = await hre.ethers.getSigners();
  console.log("Deploying with account:", deployer.address);

  // Never deploy from a wallet whose key is known to be leaked.
  const COMPROMISED = ["0xF9f6419b00ce83C1747C04A25729Cb9B0352C21a"];
  if (COMPROMISED.some((a) => a.toLowerCase() === deployer.address.toLowerCase())) {
    throw new Error("DEPLOYER_PRIVATE_KEY is a compromised wallet. Put the new wallet's key in .env.");
  }

  // Keep a record of the deployment being replaced.
  const deploymentPath = path.join(__dirname, "..", "build", "deployment.json");
  if (hre.network.name !== "hardhat" && fs.existsSync(deploymentPath)) {
    const previous = JSON.parse(fs.readFileSync(deploymentPath, "utf8"));
    const backup = path.join(__dirname, "..", "build", `deployment.previous-${previous.address}.json`);
    fs.writeFileSync(backup, JSON.stringify(previous, null, 2));
    console.log("Previous deployment saved ->", path.relative(process.cwd(), backup));
  }

  const factory = new hre.ethers.ContractFactory(artifact.abi, artifact.bytecode, deployer);
  const contract = await factory.deploy();
  await contract.waitForDeployment();

  const address = await contract.getAddress();
  console.log("CertificateSBT deployed at:", address);

  const deploymentInfo = {
    network: hre.network.name,
    address,
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    abiPath: "build/CertificateSBT.json",
  };
  fs.writeFileSync(
    path.join(__dirname, "..", "build", "deployment.json"),
    JSON.stringify(deploymentInfo, null, 2)
  );
  console.log("Saved deployment info -> build/deployment.json");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
