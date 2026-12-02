"""Integration tests for authentication API endpoints."""

from hashlib import sha256

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from glean_database.models import User


class TestAuthRegister:
    """Test user registration endpoint."""

    @pytest.mark.asyncio
    async def test_register_success(self, client: AsyncClient):
        """Test successful user registration."""
        response = await client.post(
            "/api/auth/register",
            json={"email": "newuser@example.com", "name": "New User", "password": "SecurePass123"},
        )

        assert response.status_code == 201
        data = response.json()

        assert "user" in data
        assert "tokens" in data

        assert data["user"]["email"] == "newuser@example.com"
        assert data["user"]["name"] == "New User"
        assert "id" in data["user"]

        assert "access_token" in data["tokens"]
        assert "refresh_token" in data["tokens"]

    @pytest.mark.asyncio
    async def test_register_duplicate_email(self, client: AsyncClient, test_user):
        """Test registration with existing email."""
        response = await client.post(
            "/api/auth/register",
            json={"email": test_user.email, "name": "Another User", "password": "SecurePass123"},
        )

        assert response.status_code == 400
        assert "already registered" in response.json()["detail"].lower()

    @pytest.mark.asyncio
    async def test_register_invalid_email(self, client: AsyncClient):
        """Test registration with invalid email format."""
        response = await client.post(
            "/api/auth/register",
            json={"email": "not-an-email", "name": "Test User", "password": "SecurePass123"},
        )

        assert response.status_code == 422

    @pytest.mark.asyncio
    async def test_register_missing_fields(self, client: AsyncClient):
        """Test registration with missing required fields."""
        response = await client.post("/api/auth/register", json={"email": "test@example.com"})

        assert response.status_code == 422


class TestAuthLogin:
    """Test user login endpoint."""

    @pytest.mark.asyncio
    async def test_login_success(self, client: AsyncClient, test_user):
        """Test successful user login."""
        response = await client.post(
            "/api/auth/login", json={"email": test_user.email, "password": "TestPass123"}
        )

        assert response.status_code == 200
        data = response.json()

        assert "user" in data
        assert "tokens" in data

        assert data["user"]["email"] == test_user.email
        assert "access_token" in data["tokens"]
        assert "refresh_token" in data["tokens"]

    @pytest.mark.asyncio
    async def test_login_wrong_password(self, client: AsyncClient, test_user):
        """Test login with incorrect password."""
        response = await client.post(
            "/api/auth/login", json={"email": test_user.email, "password": "WrongPassword123"}
        )

        assert response.status_code == 401

    @pytest.mark.asyncio
    async def test_login_nonexistent_user(self, client: AsyncClient):
        """Test login with non-existent email."""
        response = await client.post(
            "/api/auth/login",
            json={"email": "nonexistent@example.com", "password": "SomePassword123"},
        )

        assert response.status_code == 401

    @pytest.mark.asyncio
    async def test_login_missing_fields(self, client: AsyncClient):
        """Test login with missing fields."""
        response = await client.post("/api/auth/login", json={"email": "test@example.com"})

        assert response.status_code == 422


class TestAuthRefresh:
    """Test token refresh endpoint."""

    @pytest.mark.asyncio
    async def test_refresh_token_success(self, client: AsyncClient, test_user):
        """Test successful token refresh."""
        # First login to get tokens
        login_response = await client.post(
            "/api/auth/login", json={"email": test_user.email, "password": "TestPass123"}
        )

        refresh_token = login_response.json()["tokens"]["refresh_token"]

        # Refresh the token
        response = await client.post("/api/auth/refresh", json={"refresh_token": refresh_token})

        assert response.status_code == 200
        data = response.json()

        assert "access_token" in data
        assert "refresh_token" in data

    @pytest.mark.asyncio
    async def test_refresh_invalid_token(self, client: AsyncClient):
        """Test refresh with invalid token."""
        response = await client.post(
            "/api/auth/refresh", json={"refresh_token": "invalid.token.here"}
        )

        assert response.status_code == 401

    @pytest.mark.asyncio
    async def test_refresh_with_access_token(self, client: AsyncClient, auth_headers):
        """Test that access token cannot be used to refresh."""
        # Extract the token from auth headers
        access_token = auth_headers["Authorization"].split(" ")[1]

        response = await client.post("/api/auth/refresh", json={"refresh_token": access_token})

        assert response.status_code == 401


class TestAuthMe:
    """Test get current user endpoint."""

    @pytest.mark.asyncio
    async def test_get_me_success(self, client: AsyncClient, test_user, auth_headers):
        """Test getting current user info with valid token."""
        response = await client.get("/api/auth/me", headers=auth_headers)

        assert response.status_code == 200
        data = response.json()

        assert data["email"] == test_user.email
        assert data["name"] == test_user.name
        assert data["id"] == str(test_user.id)

    @pytest.mark.asyncio
    async def test_get_me_no_token(self, client: AsyncClient):
        """Test getting current user without token."""
        response = await client.get("/api/auth/me")

        # FastAPI's HTTPBearer returns 401 when no credentials provided
        assert response.status_code == 401

    @pytest.mark.asyncio
    async def test_get_me_invalid_token(self, client: AsyncClient):
        """Test getting current user with invalid token."""
        response = await client.get(
            "/api/auth/me", headers={"Authorization": "Bearer invalid.token.here"}
        )

        assert response.status_code == 401


class TestAuthProviders:
    """Test the public provider-discovery endpoint."""

    @pytest.mark.asyncio
    async def test_providers_reports_oidc_disabled_by_default(self, client: AsyncClient):
        """OIDC is off unless the server is configured for it."""
        response = await client.get("/api/auth/providers")

        assert response.status_code == 200
        assert response.json() == {"oidc_enabled": False}


class TestProfileUpdates:
    @pytest.mark.asyncio
    async def test_rename_preserves_provider_username(
        self,
        client: AsyncClient,
        auth_headers: dict[str, str],
        db_session: AsyncSession,
        test_user: User,
    ) -> None:
        test_user.username = "provider-handle"
        await db_session.commit()

        response = await client.patch(
            "/api/auth/me", json={"name": "  新名称  "}, headers=auth_headers
        )

        assert response.status_code == 200
        assert response.json()["name"] == "新名称"
        assert response.json()["username"] == "provider-handle"
        assert (await client.get("/api/auth/me", headers=auth_headers)).json()["name"] == "新名称"

        response = await client.patch("/api/auth/me", json={"name": "  "}, headers=auth_headers)
        assert response.status_code == 422

    @pytest.mark.asyncio
    async def test_changed_password_works_for_login(self, client: AsyncClient) -> None:
        email = "change-password@example.com"
        current = sha256(b"original-password").hexdigest()
        new = sha256(b"replacement-password").hexdigest()
        response = await client.post(
            "/api/auth/register", json={"email": email, "name": "Reader", "password": current}
        )
        assert response.status_code == 201
        data = response.json()
        assert data["user"]["has_local_password"] is True
        headers = {"Authorization": f"Bearer {data['tokens']['access_token']}"}

        response = await client.post(
            "/api/auth/me/password",
            headers=headers,
            json={"current_password": new, "new_password": new},
        )
        assert response.status_code == 400
        assert response.json()["detail"] == "Current password is incorrect"

        response = await client.post(
            "/api/auth/me/password",
            headers=headers,
            json={"current_password": current, "new_password": new},
        )
        assert response.status_code == 204
        assert (
            await client.post("/api/auth/login", json={"email": email, "password": current})
        ).status_code == 401
        assert (
            await client.post("/api/auth/login", json={"email": email, "password": new})
        ).status_code == 200

    @pytest.mark.asyncio
    async def test_password_change_requires_local_credentials(
        self,
        client: AsyncClient,
        auth_headers: dict[str, str],
        db_session: AsyncSession,
        test_user: User,
    ) -> None:
        test_user.password_hash = None
        test_user.primary_auth_provider = "oidc"
        await db_session.commit()

        response = await client.get("/api/auth/me", headers=auth_headers)
        assert response.json()["has_local_password"] is False

        passwords = {"current_password": "old-password", "new_password": "new-password"}
        assert (await client.post("/api/auth/me/password", json=passwords)).status_code == 401
        response = await client.post("/api/auth/me/password", headers=auth_headers, json=passwords)
        assert response.status_code == 403
        await db_session.refresh(test_user)
        assert test_user.password_hash is None

    @pytest.mark.asyncio
    async def test_password_validation_redacts_credentials(
        self, client: AsyncClient, auth_headers: dict[str, str]
    ) -> None:
        response = await client.post(
            "/api/auth/me/password",
            headers=auth_headers,
            json={"current_password": "a" * 73, "new_password": "secret"},
        )
        assert response.status_code == 422
        assert response.json() == {"detail": "Invalid password input"}


class TestAuthLogout:
    """Test logout endpoint."""

    @pytest.mark.asyncio
    async def test_logout_success(self, client: AsyncClient):
        """Test logout endpoint (placeholder functionality)."""
        response = await client.post("/api/auth/logout")

        assert response.status_code == 200
        assert "message" in response.json()
